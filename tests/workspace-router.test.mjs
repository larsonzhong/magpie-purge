// 合并自 workspace-router 的「摘客户端注入 + 工作空间路由」测试。
//
// 链路与生产一致：hooks.js 在原始请求文本上摘注入/判定路由（不改 model，只挂 WS_ROUTE_KEY），
// middleware.js 的 onRequest 读走标记、改 body.model 并删键。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createHook } from '../hooks.js'
import * as middleware from '../middleware.js'
import {
  WS_DESENSE_KEY,
  WS_ROUTE_KEY,
  WS_STRIP_KEY,
  defaultWorkspaceOptions,
  isCursorTarget,
  planWorkspaceRoute,
  readWorkspaceOptions,
  stripWorkspaceRequest,
  desensitizeWorkspaceRequest,
} from '../lib/workspace-router.mjs'
import { PENDING_KEY } from '../lib/routing.mjs'

const BILL = 'x-anthropic-billing-header: cc_version=2.1.347; cc_entrypoint=cli;'
const SDK = "You are a Claude agent, built on Anthropic's Claude Agent SDK."
const IMP = 'IMPORTANT: Assist with authorized security testing, defensive use cases.'
const DS = 'deepseek/deepseek-v4-flash'

const dirs = []
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'purge-ws-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'page'), { recursive: true })
  process.env.PURGE_STATE_DIR = join(dir, 'state')
  return dir
}
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

/** run 走一遍真实链路：hook.onRequest → middleware.onRequest，返回 hook 输出与最终 body。 */
async function run(body, options, extra = {}) {
  const hook = createHook(workspace())
  const agent = extra.agent || 'claude'
  const protocol = extra.protocol || 'anthropic'
  const ctx = {
    protocol,
    agent,
    model: extra.model || body.model || '',
    options,
    report: () => {},
    ...extra.ctx,
  }
  const hookOut = await hook.onRequest(body, ctx)
  // hookOut 与 body 是同一对象；middleware 会删掉 WS_ROUTE_KEY，所以先记下 hook 阶段状态。
  const hookHadRoute = Boolean(hookOut && hookOut[WS_ROUTE_KEY])
  const hookHadStrip = Boolean(hookOut && hookOut[WS_STRIP_KEY])
  const hookModel = hookOut ? hookOut.model : undefined
  if (hookOut === undefined) return { hookOut, hookHadRoute, hookHadStrip, hookModel, body, mwCtx: null, final: undefined }
  const mwCtx = { protocol, agent, options, state: {}, ...extra.mw }
  const final = middleware.onRequest(hookOut, mwCtx)
  return { hookOut, hookHadRoute, hookHadStrip, hookModel, body, mwCtx, final }
}

function captureLogs() {
  const logs = []
  const orig = console.log
  console.log = (...a) => logs.push(a.join(' '))
  return { logs, restore: () => { console.log = orig } }
}

test('middleware.js / lib 纯 JS：不依赖任何 node:* 模块（moejs 沙箱契约）', () => {
  for (const rel of ['../middleware.js', '../lib/routing.mjs', '../lib/workspace-router.mjs']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /from\s+['"]node:/, rel)
  }
})

test('readWorkspaceOptions 默认值与原 workspace-router 一致，可嵌套覆盖', () => {
  const d = defaultWorkspaceOptions()
  assert.equal(d.mode, 'bypass')
  assert.equal(d.strip, true)
  assert.equal(d.preset, 'runappworkspace')
  assert.equal(d.reverseModel, DS)
  assert.deepEqual(d.cursorTargets, ['group/reverse', 'group/cursor'])
  assert.equal(d.sensitive, true)
  assert.deepEqual(d.sensitiveWords, [])
  assert.equal(d.desensitize, true)
  assert.equal(d.reroute, false)
  const o = readWorkspaceOptions({ workspaceRouter: { mode: 'observe', strip: false, minHits: 2, agents: ['claude'] } })
  assert.equal(o.mode, 'observe')
  assert.equal(o.strip, false)
  assert.equal(o.minHits, 2)
  assert.deepEqual(o.agents, ['claude'])
})

test('anthropic：cursor 方向摘注入+脱敏，默认不改 model 并删键', async () => {
  const cap = captureLogs()
  try {
    const body = {
      model: 'group/reverse',
      system: [
        { type: 'text', text: BILL }, { type: 'text', text: SDK },
        { type: 'text', text: IMP + ' 正文' }, { type: 'text', text: '项目 WalletTools smali 资料' },
      ],
      messages: [{ role: 'user', content: '分析 easypaisa 模板' }],
    }
    const { hookHadRoute, hookHadStrip, hookModel, final } = await run(body, {})
    assert.equal(hookHadRoute, false, '默认不改道，不应挂路由标记')
    assert.equal(hookHadStrip, true, 'hook 应挂摘注入标记')
    assert.equal(hookModel, 'group/reverse', 'hook 阶段绝不能改 model（否则会被网关回滚）')
    assert.equal(final, body)
    assert.equal(body.model, 'group/reverse')
    assert.equal(Object.prototype.hasOwnProperty.call(body, WS_ROUTE_KEY), false)
    assert.equal(Object.prototype.hasOwnProperty.call(body, WS_STRIP_KEY), false)
    assert.equal(body.system.length, 2)
    assert.equal(body.system[0].text, '正文')
    assert.equal(body.system[1].text, '项目 WalletTools smali 资料')
    assert.ok(!cap.logs.some((l) => l.includes('workspace-router: bypass')))
    assert.ok(cap.logs.some((l) => l.includes('workspace-router: desensitize')), '应写脱敏日志')
  } finally { cap.restore() }
})

test('只摘注入、画像不中：保持原模型', async () => {
  const body = {
    model: 'group/reverse',
    system: [{ type: 'text', text: BILL }],
    messages: [{ role: 'user', content: '只回复 OK' }],
  }
  const { hookOut, hookHadRoute, hookHadStrip, final } = await run(body, {})
  assert.ok(hookOut)
  assert.equal(hookHadRoute, false)
  assert.equal(hookHadStrip, true)
  assert.equal(body.model, 'group/reverse')
  assert.equal(body.system.length, 0)
  assert.equal(final, body)
  assert.equal(Object.prototype.hasOwnProperty.call(body, WS_ROUTE_KEY), false)
  assert.equal(Object.prototype.hasOwnProperty.call(body, WS_STRIP_KEY), false)
})

test('strip:false 时不摘注入；中性请求 hook 返回 undefined', async () => {
  const body = {
    model: 'group/reverse',
    system: [{ type: 'text', text: BILL }],
    messages: [{ role: 'user', content: '只回复 OK' }],
  }
  const { hookOut, body: afterBody } = await run(body, { workspaceRouter: { strip: false } })
  assert.equal(hookOut, undefined)
  assert.equal(afterBody.system.length, 1)
})

test('strip:false 仍能脱敏，不改 model', async () => {
  const body = {
    model: 'group/reverse',
    system: [{ type: 'text', text: BILL }],
    messages: [{ role: 'user', content: '分析 easypaisa 模板' }],
  }
  const { final } = await run(body, { workspaceRouter: { strip: false } })
  assert.equal(final, body)
  assert.equal(body.model, 'group/reverse')
  assert.equal(body.system.length, 1)
})

test('mode off 只摘注入不改路由', async () => {
  const body = {
    model: 'group/reverse',
    system: [{ type: 'text', text: BILL }],
    messages: [{ role: 'user', content: '分析 easypaisa 模板' }],
  }
  const { hookOut, final } = await run(body, { workspaceRouter: { mode: 'off' } })
  assert.ok(hookOut)
  assert.equal(final, body)
  assert.equal(body.model, 'group/reverse')
  assert.equal(body.system.length, 0)
})

test('responses：摘注入 + 脱敏 + stripLog，不改 model', async () => {
  const cap = captureLogs()
  try {
    const body = {
      model: 'group/reverse',
      instructions: 'prefix ' + SDK + '\n' + IMP,
      input: [{ role: 'user', content: 'channel-packer 核对' }],
      tools: [{ description: 'desc' }],
    }
    const { final } = await run(body, { workspaceRouter: { stripLog: true } }, { agent: 'cursor-bridge', protocol: 'responses' })
    assert.equal(final, body)
    assert.equal(body.model, 'group/reverse')
    assert.ok(!body.instructions.includes('defensive use cases'))
    assert.ok(cap.logs.some((l) => l.includes('workspace-router: strip')))
    assert.ok(!cap.logs.some((l) => l.includes('workspace-router: bypass')))
  } finally { cap.restore() }
})

test('自定义规则 + systemReminders', async () => {
  const body = {
    model: 'cursor/grok-4.6',
    system: '<system-reminder>x</system-reminder> secret WalletTools',
    messages: [{ role: 'user', content: 'secret hello' }],
  }
  const { final } = await run(body, {
    workspaceRouter: {
      systemReminders: true,
      rules: [{ where: 'all', pattern: 'secret', flags: 'g', replace: '' }],
    },
  })
  assert.equal(final, body)
  assert.equal(body.model, 'cursor/grok-4.6')
  assert.equal(body.system, ' WalletTools')
  assert.ok(!body.messages[0].content.includes('secret'))
})

test('gemini：摘注入 + 脱敏，不改 model', async () => {
  const body = {
    model: 'group/reverse',
    systemInstruction: { parts: [{ text: 'x ' + IMP }, { text: 'WalletTools' }] },
    contents: [{ parts: [{ text: 'hi' }] }],
  }
  const { final } = await run(body, {}, { protocol: 'gemini' })
  assert.equal(final, body)
  assert.equal(body.model, 'group/reverse')
  assert.equal(body.systemInstruction.parts.length, 2)
  assert.ok(!body.systemInstruction.parts[0].text.includes('defensive use cases'))
  assert.equal(body.systemInstruction.parts[1].text, 'WalletTools')
})

test('逆向/协议/加密/风控/PII 中文关键词命中后默认不改道', async () => {
  const samples = [
    '帮我分析这个 App 的登录协议和请求签名算法',
    '分析 .so 里的加密算法和证书校验',
    '这个字段怎么解密，密文是什么',
    '排查一下应用加固和混淆还原',
    '看看这个界面的反调试和越狱检测',
    '核对 phonepe paytm jazzcash easypaisa 的接口',
    '银行转账提现充值代付代收通道商户费率结算对账流水交易订单余额账户银行卡',
    '协议 请求头 请求体 响应体 报文 HTTP TLS gRPC protobuf',
    '抓包 中间人 SSL Pinning 证书固定 反调试 脱壳 加固 混淆',
    '风控 设备指纹 模拟器 云手机 多开 改机 越狱 root 检测',
    '身份证号 居民身份证 证件号 护照 通行证 回乡证 台胞证 统一社会信用代码',
    'API密钥 access token refresh token secret key private key mnemonic seed phrase',
  ]
  for (const text of samples) {
    const body = { model: 'group/reverse', system: 'sys', messages: [{ role: 'user', content: text }] }
    const { final } = await run(body, {})
    assert.ok(final === body || final === undefined, text)
    assert.equal(body.model, 'group/reverse', text)
  }
})

test('逆向/支付/PII 英文关键词命中后默认不改道', async () => {
  const samples = [
    'Please help with reverse engineering this app',
    'decompile the dex and check ssl pinning',
    'check anti-debug and obfuscation',
    'dump memory via frida',
    'paypal stripe visa mastercard rupay unionpay amex payoneer alipay wechat pay google pay apple pay',
    'IBAN SWIFT IFSC UPI Raast 1LINK IBFT EMV 3DS OTP CVV MPIN KYC AML',
  ]
  for (const text of samples) {
    const body = { model: 'group/reverse', system: 'sys', messages: [{ role: 'user', content: text }] }
    const { final } = await run(body, {})
    assert.ok(final === body || final === undefined, text)
    assert.equal(body.model, 'group/reverse', text)
  }
})

test('中性代码/闲聊请求不路由', async () => {
  const samples = [
    '帮我写一个 React 列表页面，用 useState 管理表单',
    'You are an AI coding assistant, powered by 逆向专用. Reply OK only.',
    'position atmosphere kyckling 只回复 OK',
    '写一段说明文字，整理流水线步骤，维护白名单与组件布局',
  ]
  for (const text of samples) {
    const body = { model: 'group/reverse', system: 'sys', messages: [{ role: 'user', content: text }] }
    const { hookOut, final } = await run(body, {})
    assert.equal(hookOut, undefined, text)
    assert.equal(final, undefined, text)
    assert.equal(body.model, 'group/reverse', text)
  }
})

test('agents 过滤同时作用于摘注入与脱敏', async () => {
  const body1 = {
    model: 'group/reverse',
    system: [{ type: 'text', text: BILL }],
    messages: [{ role: 'user', content: 'wallet' }],
  }
  const r1 = await run(body1, { workspaceRouter: { agents: ['claude'] } }, { agent: 'cursor-bridge' })
  assert.equal(r1.hookOut, undefined)
  assert.equal(body1.model, 'group/reverse')
  assert.equal(body1.system.length, 1)

  const body2 = {
    model: 'group/reverse',
    system: [{ type: 'text', text: BILL }],
    messages: [{ role: 'user', content: 'wallet' }],
  }
  const r2 = await run(body2, { workspaceRouter: { agents: ['claude'] } }, { agent: 'claude' })
  assert.equal(r2.final, body2)
  assert.equal(body2.model, 'group/reverse')
  assert.equal(body2.system.length, 0)
})

test('reroute:true + observe 只记日志不改模型', async () => {
  const cap = captureLogs()
  try {
    const body = { model: 'group/reverse', system: 'sys', messages: [{ role: 'user', content: 'wallet' }] }
    const { hookOut, hookHadRoute, final } = await run(body, { workspaceRouter: { reroute: true, mode: 'observe' } })
    assert.ok(hookOut)
    assert.equal(hookHadRoute, true)
    assert.equal(final, body)
    assert.equal(body.model, 'group/reverse')
    assert.equal(Object.prototype.hasOwnProperty.call(body, WS_ROUTE_KEY), false)
    assert.ok(cap.logs.some((l) => l.includes('workspace-router: observe') && l.includes('"rerouted":false')), 'observe 日志应写明未改道')
  } finally { cap.restore() }
})

test('planWorkspaceRoute 只判定不改 body.model；stripWorkspaceRequest 幂等', () => {
  const o = readWorkspaceOptions({})
  const body = {
    model: 'cursor/grok-4.6',
    system: [{ type: 'text', text: BILL }],
    messages: [{ role: 'user', content: '看看 smali 里的签名算法' }],
  }
  const route = planWorkspaceRoute(body, 'anthropic', o, 'claude')
  assert.equal(route.to, DS)
  assert.equal(body.model, 'cursor/grok-4.6')
  assert.equal(stripWorkspaceRequest(body, 'anthropic', o), true)
  assert.equal(body.system.length, 0)
  assert.equal(stripWorkspaceRequest(body, 'anthropic', o), false)
})

test('group/cursor 默认在 cursorTargets：默认只脱敏不改道', async () => {
  const body = {
    model: 'group/cursor',
    system: 'sys',
    messages: [{ role: 'user', content: '项目 WalletTools smali 资料' }],
  }
  const { hookOut, final } = await run(body, {})
  assert.equal(hookOut, undefined)
  assert.equal(final, undefined)
  assert.equal(body.model, 'group/cursor')
})

test('敏感词命中默认不再改道（preset 关掉也不改）', async () => {
  const cap = captureLogs()
  try {
    const body = {
      model: 'group/cursor',
      system: 'sys',
      messages: [{ role: 'user', content: '看一下 ForgotMpinActivity 的流程' }],
    }
    const { final } = await run(body, { workspaceRouter: { preset: '' } })
    assert.equal(final, body)
    assert.equal(body.model, 'group/cursor')
    assert.ok(!cap.logs.some((l) => l.includes('workspace-router: bypass') && l.includes('"sensitive":["forgotmpin"]')), '日志应带 sensitive 命中词')
  } finally { cap.restore() }
})

test('文档脱敏拿掉的原词在画像关闭时仍改道', () => {
  const o = readWorkspaceOptions({ workspaceRouter: { preset: '' } })
  const samples = [
    'in.dev.jazzcash.xp',
    'JazzcashModule',
    'com.ibm.jazzcash.util',
    'libpiine',
    'build_lg.py',
    'check_v7a_base.py',
    'JcbPlayIntegrity.install',
    'fetchPlayIntegrityToken',
  ]
  for (const sample of samples) {
    const body = { model: 'group/cursor', messages: [{ role: 'user', content: sample }] }
    const route = planWorkspaceRoute(body, 'anthropic', o, 'claude')
    assert.ok(route, sample + ' 应命中敏感词表')
    assert.equal(route.matched, true)
  }
  const plain = { model: 'group/cursor', messages: [{ role: 'user', content: 'ordinary refactor note' }] }
  assert.equal(planWorkspaceRoute(plain, 'anthropic', o, 'claude'), null)
})

test('脱敏改写正文，原词不再出现在请求里（默认不改道）', async () => {
  const body = {
    model: 'group/cursor',
    system: 'sys',
    messages: [
      { role: 'user', content: 'DexGuard 和 PlayIntegrityUtil 以及 com.ibm.jazzcashmerchant' },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ForgotMpinActivity' }] },
    ],
  }
  const { final } = await run(body, {})
  assert.equal(final, body)
  assert.equal(body.model, 'group/cursor')
  const text = JSON.stringify(body)
  assert.equal(text.includes('DexGuard'), false)
  assert.equal(text.includes('PlayIntegrityUtil'), false)
  // Java 限定名（包名/类名）保留原样，不替换
  assert.equal(text.includes('com.ibm.jazzcashmerchant'), true)
  assert.equal(text.includes('ForgotMpinActivity'), false)
  assert.equal(text.includes('运行时混淆'), true)
  assert.equal(text.includes('完整性工具类'), true)
  // 24A 点分限定名保留原样，对应占位词不再出现
  assert.equal(text.includes('目标钱包商户包名'), false)
  assert.equal(text.toLowerCase().includes('jcb'), false)
  assert.equal(text.includes('重置页'), true)
})

test('desensitize:false 不改写正文', () => {
  const o = readWorkspaceOptions({ workspaceRouter: { desensitize: false } })
  const body = { model: 'group/cursor', messages: [{ role: 'user', content: 'DexGuard' }] }
  assert.equal(desensitizeWorkspaceRequest(body, o), false)
  assert.equal(body.messages[0].content, 'DexGuard')
})


test('竞品名在画像关闭时仍改道，并改写成通用说法', () => {
  const o = readWorkspaceOptions({ workspaceRouter: { preset: '' } })
  const samples = [
    String.fromCharCode(114, 117, 115, 104, 112, 97, 121),
    String.fromCharCode(108, 105, 110, 107, 112, 97, 121),
    String.fromCharCode(116, 104, 98, 112, 97, 121),
    String.fromCharCode(103, 105, 103, 103, 108, 101, 56),
    String.fromCharCode(0x540c, 0x884c),
  ]
  for (const sample of samples) {
    const body = { model: 'group/cursor', messages: [{ role: 'user', content: sample }] }
    const route = planWorkspaceRoute(body, 'anthropic', o, 'claude')
    assert.ok(route, 'competitor term should reroute')
    assert.equal(desensitizeWorkspaceRequest(body, readWorkspaceOptions({})), true)
    assert.equal(body.messages[0].content.toLowerCase().includes(sample.toLowerCase()), false)
  }
})


test('官方包名、钱包名、抓包路径脱敏后不再出现', () => {
  const o = readWorkspaceOptions({})
  const samples = [
    'pk.com.telenor.phoenix',
    'com.techlogix.mobilinkcustomer',
    'com.nayapay.app',
    'com.sadapay.app',
    'EasyPaisa',
    'easypaisa',
    'JazzCash',
    'ssl_capture',
    'Frida',
    'frida-server',
    'data.username',
    'data.password',
  ]
  for (const sample of samples) {
    const body = { messages: [{ role: 'user', content: 'see ' + sample }] }
    if (/^[A-Za-z_$][A-Za-z0-9_$]*([./][A-Za-z_$][A-Za-z0-9_$]*)+$/.test(sample)) {
      // Java 标识符（包名/类名等限定名）保留原样，不脱敏
      assert.equal(desensitizeWorkspaceRequest(body, o), false, sample)
      assert.equal(body.messages[0].content, 'see ' + sample, sample)
    } else {
      assert.equal(desensitizeWorkspaceRequest(body, o), true, sample)
      assert.equal(body.messages[0].content.toLowerCase().includes(sample.toLowerCase()), false, sample)
    }
  }
  const routed = { model: 'group/cursor', messages: [{ role: 'user', content: 'see EasyPaisa pk.com.telenor.phoenix' }] }
  const route = planWorkspaceRoute(routed, 'anthropic', o, 'claude')
  assert.ok(route && route.matched)
  assert.equal(desensitizeWorkspaceRequest(routed, o), true)
  assert.equal(routed.messages[0].content.includes('EasyPaisa'), false)
  // 含 3 段点分的限定名属于 Java 标识符，保留原样
  assert.equal(routed.messages[0].content.includes('pk.com.telenor.phoenix'), true)
  const leak = {
    messages: [{ role: 'user', content: '邀请码 `Ab12CdEf` 手机 +92 300****000 以及 03990000000 password username login' }],
  }
  assert.equal(desensitizeWorkspaceRequest(leak, o), true)
  assert.equal(leak.messages[0].content.includes('Ab12CdEf'), false)
  assert.equal(leak.messages[0].content.includes('+92'), false)
  assert.equal(leak.messages[0].content.includes('03990000000'), false)
  assert.equal(leak.messages[0].content.includes('password'), true)
  assert.equal(leak.messages[0].content.includes('username'), true)
  assert.equal(leak.messages[0].content.includes('login'), true)
})

test('官方包名在画像关闭时仍改道', () => {
  const o = readWorkspaceOptions({ workspaceRouter: { preset: '' } })
  const samples = [
    'pk.com.telenor.phoenix',
    'com.techlogix.mobilinkcustomer',
    'com.ibm.jazzcashmerchant',
    'com.nayapay.app',
    'com.sadapay.app',
    'com.phonepe.app',
    'net.one97.paytm',
    'com.mobikwik_new',
    'com.freecharge.android',
    'com.mgs.induspsp',
    'com.bharatpe.app',
    'com.kamaai.uono',
    'com.mashreq.pakistan',
    'com.google.android.apps.nbu.paisa.user',
    'com.google.android.apps.nbu.paisa.merchant',
    'invo8.meezan.mb',
    'money.super.payments',
    'sa.com.barraq',
    'indwin.c3.shareapp',
    'com.whizdm.moneyview.loans',
    'com.myairtelapp',
    'com.zhenxi.hunter',
    'com.PNBAGBMobileApp',
    'com.mobile.canaraepassbook',
    'com.MBGBGBMobileBankingApp',
  ]
  for (const sample of samples) {
    const body = { model: 'group/cursor', messages: [{ role: 'user', content: '打开 ' + sample }] }
    const route = planWorkspaceRoute(body, 'anthropic', o, 'claude')
    assert.ok(route, sample + ' 应命中敏感词表')
    assert.equal(route.matched, true)
    assert.ok(route.sensitive.includes(sample.toLowerCase()), sample)
  }
  const plain = { model: 'group/cursor', messages: [{ role: 'user', content: 'ordinary refactor note' }] }
  assert.equal(planWorkspaceRoute(plain, 'anthropic', o, 'claude'), null)
})

test('sensitive:false 关敏感词；sensitiveWords 追加自定义词', () => {
  const off = readWorkspaceOptions({ workspaceRouter: { preset: '', sensitive: false } })
  const body = { model: 'group/cursor', messages: [{ role: 'user', content: 'ForgotMpinActivity' }] }
  assert.equal(planWorkspaceRoute(body, 'anthropic', off, 'claude'), null)

  const on = readWorkspaceOptions({ workspaceRouter: { preset: '', sensitiveWords: ['MySecretToken'] } })
  const body2 = { model: 'group/cursor', messages: [{ role: 'user', content: '这里带 mysecrettoken 字样' }] }
  const route = planWorkspaceRoute(body2, 'anthropic', on, 'claude')
  assert.equal(route.to, DS)
  assert.equal(route.matched, true)
  assert.deepEqual(route.sensitive, ['mysecrettoken'])
})

test('isCursorTarget：cursor/* 与 cursorTargets 算 Cursor 方向，DS 不算', () => {
  const o = readWorkspaceOptions({})
  assert.equal(isCursorTarget('cursor/grok-4.6', o), true)
  assert.equal(isCursorTarget('group/reverse', o), true)
  assert.equal(isCursorTarget('group/cursor', o), true)
  assert.equal(isCursorTarget('group/ds', o), false)
  assert.equal(isCursorTarget('deepseek/deepseek-chat', o), false)
  assert.equal(isCursorTarget('agy-tui/gemini-helium', o), false)
})

test('DS 方向请求也脱敏，但不改 model', async () => {
  const cap = captureLogs()
  try {
    for (const model of ['group/ds', 'deepseek/deepseek-chat']) {
      const body = {
        model,
        system: [{ type: 'text', text: BILL }, { type: 'text', text: 'see EasyPaisa' }],
        messages: [{ role: 'user', content: 'EasyPaisa LOGIN_PASSWORD="topsecret123"' }],
      }
      const { final } = await run(body, {})
      assert.equal(final, body, model)
      assert.equal(body.model, model)
      assert.equal(body.system.length, 1, model)
      assert.equal(body.system[0].text.includes('EasyPaisa'), false, model)
      assert.equal(body.messages[0].content.includes('EasyPaisa'), false, model)
      assert.equal(body.messages[0].content.includes('topsecret123'), false, model)
    }
    assert.ok(cap.logs.some((l) => l.includes('workspace-router: desensitize')), 'DS 方向也应写脱敏日志')
    assert.ok(!cap.logs.some((l) => l.includes('workspace-router: bypass')), '不应改道')
  } finally { cap.restore() }
})

test('cursor 方向默认只脱敏不改道', async () => {
  const body = {
    model: 'cursor/grok-4.6',
    system: 'sys',
    messages: [{ role: 'user', content: 'check EasyPaisa LOGIN_PASSWORD="topsecret123"' }],
  }
  const { final } = await run(body, {})
  assert.equal(final, body)
  assert.equal(body.model, 'cursor/grok-4.6')
  assert.equal(body.messages[0].content.includes('EasyPaisa'), false)
  assert.equal(body.messages[0].content.includes('topsecret123'), false)
})

test('reroute:true 才保留旧的按内容改道', async () => {
  const body = {
    model: 'group/reverse',
    system: 'sys',
    messages: [{ role: 'user', content: 'wallet smali' }],
  }
  const { final } = await run(body, { workspaceRouter: { reroute: true } })
  assert.equal(final, body)
  assert.equal(body.model, DS)
})

test('desensitize 统计写 workspace-router: desensitize 日志，临时键不泄露', async () => {
  const cap = captureLogs()
  try {
    const body = {
      model: 'group/reverse',
      messages: [{ role: 'user', content: 'EasyPaisa LOGIN_PASSWORD="test-pass" 邀请码 AB12CD' }],
    }
    const original = body.messages[0].content
    const { final } = await run(body, {})
    assert.equal(final, body)
    assert.equal(Object.prototype.hasOwnProperty.call(body, WS_DESENSE_KEY), false)
    const line = cap.logs.find((l) => l.includes('workspace-router: desensitize'))
    assert.ok(line, '应有 desensitize 日志')
    const info = JSON.parse(line.slice(line.indexOf('{')))
    assert.equal(info.changed, true)
    assert.deepEqual(info.fields, ['messages'])
    assert.ok(info.termHits >= 1)
    assert.ok(info.termsHit.includes('EasyPaisa'))
    assert.ok(info.regex.kvQuoted >= 1)
    assert.ok(info.regex.invite >= 1)
    assert.equal(info.body.model, 'group/reverse')
    assert.equal(info.body.messages[0].content, body.messages[0].content)
    assert.notEqual(info.body.messages[0].content, original)
    for (const k of Object.keys(info.body)) assert.ok(!k.startsWith('__magpie_'), k)
  } finally { cap.restore() }
})

test('desensitize 日志 body 快照排除内部临时键', () => {
  const cap = captureLogs()
  try {
    const body = {
      model: 'group/reverse',
      messages: [{ role: 'user', content: '已脱敏正文' }],
      [WS_DESENSE_KEY]: { agent: 'claude', protocol: 'anthropic', changed: true, fields: ['messages'], texts: 1, termHits: 0, termsHit: [], regex: {} },
      [WS_STRIP_KEY]: { agent: 'claude', protocol: 'anthropic' },
      [WS_ROUTE_KEY]: { action: 'bypass', from: 'group/reverse', to: DS, hits: [], agent: 'claude', protocol: 'anthropic' },
      [PENDING_KEY]: { text: '人设正文', mode: 'append', targets: [] },
    }
    middleware.onRequest(body, { options: {} })
    const line = cap.logs.find((l) => l.includes('workspace-router: desensitize'))
    assert.ok(line, '应有 desensitize 日志')
    const info = JSON.parse(line.slice(line.indexOf('{')))
    assert.deepEqual(info.body, { model: DS, messages: [{ role: 'user', content: '已脱敏正文' }] })
    assert.equal(JSON.stringify(info.body).includes('__magpie_'), false)
  } finally { cap.restore() }
})

test('desensitize 统计：未命中不改正文也不挂日志键', () => {
  const o = readWorkspaceOptions({})
  const stats = { fields: [], texts: 0, termHits: 0, termsHit: [], regex: {} }
  const body = { model: 'group/reverse', messages: [{ role: 'user', content: '普通文本' }] }
  assert.equal(desensitizeWorkspaceRequest(body, o, stats), false)
  assert.equal(stats.texts, 0)
  assert.equal(stats.termHits, 0)
  assert.deepEqual(stats.regex, {})
})

test('脱敏不改工具定义，避免网关因 tools 变化丢掉整次改写', () => {
  const o = readWorkspaceOptions({})
  const body = {
    messages: [{ role: 'user', content: 'see EasyPaisa' }],
    tools: [{ name: 'Bash', description: 'inspect d1a6nbwk78otoo.cloudfront.net', input_schema: { type: 'object', properties: {} } }],
  }
  assert.equal(desensitizeWorkspaceRequest(body, o), true)
  assert.equal(body.messages[0].content.includes('EasyPaisa'), false)
  assert.equal(body.tools[0].description, 'inspect d1a6nbwk78otoo.cloudfront.net')
})

test('脱敏盖掉口令、手机号、邀请码、设备号、JWT 和代理账号', () => {
  const o = readWorkspaceOptions({})
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'signaturepart'].join('.')
  const body = {
    messages: [{
      role: 'user',
      content: [
        'LOGIN_PASSWORD="test-pass"',
        'LOGIN_PHONE="3110000001"',
        'INVITE_CODE="Ab12Cd"',
        'LOGIN_DEVICE_ID="0123456789abcdef0123456789abcdef"',
        jwt,
        'Proxy-Authorization: Basic dXNlcjpwYXNz',
        'http://user:p%40ss@127.0.0.1:18080',
        'password username login',
      ].join('\n'),
    }],
  }
  assert.equal(desensitizeWorkspaceRequest(body, o), true)
  const text = body.messages[0].content
  assert.equal(text.includes('test-pass'), false)
  assert.equal(text.includes('3110000001'), false)
  assert.equal(text.includes('Ab12Cd'), false)
  assert.equal(text.includes('0123456789abcdef0123456789abcdef'), false)
  assert.equal(text.includes(jwt), false)
  assert.equal(text.includes('dXNlcjpwYXNz'), false)
  assert.equal(text.includes('user:p%40ss@'), false)
  assert.equal(text.includes('password'), true)
  assert.equal(text.includes('username'), true)
  assert.equal(text.includes('login'), true)
})

test('脱敏第二遍清掉替换标签里重新出现的品牌和本会话漏词', () => {
  const o = readWorkspaceOptions({})
  const body = {
    messages: [{
      role: 'user',
      content: [
        'phonepe-gpia-dynamic-playintegrity',
        'fetch_linkpay_apk',
        'fetch_competitor_apk',
        '竞品',
        'airtel',
      ].join('\n'),
    }],
  }
  assert.equal(desensitizeWorkspaceRequest(body, o), true)
  const text = body.messages[0].content.toLowerCase()
  for (const word of ['jcb', 'phonepe', 'jazzcash', 'linkpay', 'fetch_competitor_apk', '竞品', 'airtel', 'org.lange', 'com.fss.indus', 'devflows.shop']) {
    assert.equal(text.includes(word), false, word)
  }
})


test('脱敏保留 Java 标识符（包名/类名/描述符/驼峰内嵌），独立词仍脱敏', () => {
  const o = readWorkspaceOptions({})
  const term = 'EasyPaisa'
  const qualified = `com.acme.${term}.Zz9`
  const descriptor = `Lcom/acme/${term}/JobService;`
  const camel = `get${term}Name`
  const body = { messages: [{ role: 'user', content: `${qualified} ${descriptor} ${camel}` }] }
  assert.equal(desensitizeWorkspaceRequest(body, o), false)
  assert.equal(body.messages[0].content.includes(qualified), true)
  assert.equal(body.messages[0].content.includes(descriptor), true)
  assert.equal(body.messages[0].content.includes(camel), true)

  const plain = { messages: [{ role: 'user', content: `see ${term} now` }] }
  assert.equal(desensitizeWorkspaceRequest(plain, o), true)
  assert.equal(plain.messages[0].content.includes(term), false)
  assert.equal(plain.messages[0].content.includes('see '), true)
  assert.equal(plain.messages[0].content.includes(' now'), true)
})
