// 网关侧中间件（moejs，禁止导入任何 node:* 模块）。
//
// 职责分界：
//   - hooks.js（gatewayHooks，Bun）负责读人设/技能文件与决定「当前请求是否要直接注入，或延迟到供应商阶段筛选」；
//     本地合并版还在这里做客户端注入摘除与工作空间画像判定，结果挂在 WS_ROUTE_KEY 上交下来；
//   - middleware.js（moejs）的 onRequest 在请求路由前落地 WS_ROUTE_KEY（改 body.model 并删标记），
//     并剥离临时标记键 __magpie_purge_pending__ 存入 ctx.state；
//     每条上游 provider 重试前执行 onProvider，按命中到的具体上游 provider/model 决定这一跳要不要 rewrite。
//
// 失败一律 fail-open：任何非预期输入都原样放行，绝不破坏正常对话。

import { rewrite, supported } from './lib/rewrite.mjs'
import { PENDING_KEY, matchProviderTarget } from './lib/routing.mjs'
import { WS_DESENSE_KEY, WS_ROUTE_KEY, WS_STRIP_KEY, logWorkspace, readWorkspaceOptions } from './lib/workspace-router.mjs'

export function onRequest(body, ctx) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return
  let changed = false
  const wsOptions = readWorkspaceOptions(ctx?.options)

  // 原 workspace-router 的摘注入/路由结果：hooks 阶段不能改 model，只能在这里落地并打日志
  // （hooks 的 console.log 不进 app.log）。
  if (Object.prototype.hasOwnProperty.call(body, WS_STRIP_KEY)) {
    const info = body[WS_STRIP_KEY]
    delete body[WS_STRIP_KEY]
    if (wsOptions.stripLog) {
      logWorkspace(wsOptions, 'strip', {
        agent: info?.agent || '',
        protocol: info?.protocol || '',
      })
    }
    changed = true
  }

  if (Object.prototype.hasOwnProperty.call(body, WS_ROUTE_KEY)) {
    const route = body[WS_ROUTE_KEY]
    delete body[WS_ROUTE_KEY]
    if (route && typeof route === 'object' && typeof route.to === 'string' && route.to) {
      const action = route.action === 'observe' ? 'observe' : 'bypass'
      if (action === 'bypass') body.model = route.to
      const logInfo = {
        agent: route.agent || '',
        protocol: route.protocol || '',
        from: route.from || '',
        to: route.to,
        // observe 只记日志不改 body.model：明确写出未改道，避免把日志里的 to 误读成已路由
        rerouted: action === 'bypass',
        hits: Array.isArray(route.hits) ? route.hits : [],
      }
      if (Array.isArray(route.sensitive) && route.sensitive.length) logInfo.sensitive = route.sensitive
      logWorkspace(wsOptions, action, logInfo)
    }
    changed = true
  }

  if (Object.prototype.hasOwnProperty.call(body, WS_DESENSE_KEY)) {
    const info = body[WS_DESENSE_KEY]
    delete body[WS_DESENSE_KEY]
    if (wsOptions.desenseLog && info && typeof info === 'object') {
      const logInfo = {
        agent: info.agent || '',
        protocol: info.protocol || '',
        changed: info.changed === true,
        fields: Array.isArray(info.fields) ? info.fields : [],
        texts: info.texts || 0,
        termHits: info.termHits || 0,
      }
      if (Array.isArray(info.termsHit) && info.termsHit.length) logInfo.termsHit = info.termsHit
      if (info.regex && typeof info.regex === 'object' && Object.keys(info.regex).length) logInfo.regex = info.regex
      // 脱敏后的实际请求体（去掉内部临时键），便于核对模型真正收到的内容
      const snapshot = {}
      for (const key of Object.keys(body)) {
        if (key === PENDING_KEY || key === WS_STRIP_KEY || key === WS_ROUTE_KEY || key === WS_DESENSE_KEY) continue
        snapshot[key] = body[key]
      }
      logInfo.body = snapshot
      logWorkspace(wsOptions, 'desensitize', logInfo)
    }
    changed = true
  }

  if (!Object.prototype.hasOwnProperty.call(body, PENDING_KEY)) return changed ? body : undefined

  const pending = body[PENDING_KEY]
  delete body[PENDING_KEY]

  if (pending && typeof pending === 'object' && pending.text && pending.mode) {
    if (ctx && typeof ctx === 'object') {
      if (!ctx.state || typeof ctx.state !== 'object') ctx.state = {}
      ctx.state.purgePending = {
        ...pending,
        protocol: pending.protocol || ctx.protocol || '',
      }
    }
  }
  return body
}

export function onProvider(body, ctx) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return
  let bodyPending = null
  let stripped = false
  if (Object.prototype.hasOwnProperty.call(body, PENDING_KEY)) {
    bodyPending = body[PENDING_KEY]
    delete body[PENDING_KEY]
    stripped = true
  }

  const pending = ctx?.state?.purgePending || bodyPending
  const proto = [ctx?.protocol, pending?.protocol, ctx?.provider?.protocol].find((p) => supported(p)) || ''
  if (!pending || typeof pending !== 'object' || !pending.text || !pending.mode || !proto) {
    return stripped ? body : undefined
  }

  const hit = matchProviderTarget(ctx?.provider, pending.targets)
  if (!hit) return stripped ? body : undefined

  rewrite(body, proto, pending.text, pending.mode)
  return body
}
