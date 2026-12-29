// 工作空间路由 + Claude Code 客户端注入摘除（本地合并版）。
//
// 原 workspace-router 中间件并入 magpie-purge 本地分支：
//   - 摘除 Claude Code 客户端注入（billing 头、SDK 身份块、授权安全测试声明，可配规则）
//   - 目标走 Cursor（cursor/* 或 cursorTargets 里的路由组）且请求命中 RunAppWorkspace
//     工作空间画像时，改道到非 Cursor 模型（默认 deepseek/deepseek-v4-flash）。
//
// 执行分两处（见 hooks.js / middleware.js）：
//   - 摘注入与画像判定在 hooks.js 里基于原始请求文本完成；hooks 不能改 model
//     （网关会把改 model 的 hook 当失败回滚），命中结果用临时键 WS_ROUTE_KEY 挂到 body；
//   - middleware.js 的 onRequest 读走该键、改 body.model 并删除临时键，绝不泄露给上游。
//
// 本文件是纯 ESM：middleware.js 在 moejs 沙箱里引用它，禁止导入任何 node:* 模块。

export const WS_ROUTE_KEY = '__magpie_ws_route__'
export const WS_DESENSE_KEY = '__magpie_ws_desense__'
export const WS_STRIP_KEY = '__magpie_ws_strip__'

export function defaultWorkspaceOptions() {
  return {
    mode: 'bypass',
    agents: [],
    preset: 'runappworkspace',
    cursorTargets: ['group/reverse', 'group/cursor'],
    reverseModel: 'deepseek/deepseek-v4-flash',
    codeModel: '',
    minHits: 1,
    keywords: [],
    sensitive: true,
    sensitiveWords: [],
    desensitize: true,
    desenseLog: true,
    reroute: false,
    maxScanChars: 1500000,
    log: true,
    strip: true,
    systemReminders: false,
    hookMessages: false,
    tools: false,
    rules: [],
    stripLog: false,
  }
}

// readWorkspaceOptions 从插件 options（整个 purge options 对象）的 workspaceRouter 子对象读取。
// purge 顶层已有 mode / agents（人设注入用），所以这里必须用嵌套键，不能平铺。
export function readWorkspaceOptions(raw) {
  const o = defaultWorkspaceOptions()
  const src = raw && typeof raw === 'object' && raw.workspaceRouter && typeof raw.workspaceRouter === 'object'
    ? raw.workspaceRouter
    : {}
  if (src.mode === 'observe' || src.mode === 'off' || src.mode === 'bypass') o.mode = src.mode
  if (Array.isArray(src.agents)) o.agents = src.agents.map(String)
  if (src.preset !== undefined) o.preset = String(src.preset)
  if (Array.isArray(src.cursorTargets)) o.cursorTargets = src.cursorTargets.map(String)
  if (typeof src.reverseModel === 'string') o.reverseModel = src.reverseModel
  if (typeof src.codeModel === 'string') o.codeModel = src.codeModel
  if (typeof src.minHits === 'number' && src.minHits > 0) o.minHits = src.minHits
  if (Array.isArray(src.keywords)) o.keywords = src.keywords
  if (src.sensitive === false) o.sensitive = false
  if (Array.isArray(src.sensitiveWords)) o.sensitiveWords = src.sensitiveWords.map(String)
  if (src.desensitize === false) o.desensitize = false
  if (src.desenseLog === false) o.desenseLog = false
  if (src.reroute === true) o.reroute = true
  if (typeof src.maxScanChars === 'number' && src.maxScanChars > 0) o.maxScanChars = src.maxScanChars
  if (src.log === false) o.log = false
  if (src.strip === false) o.strip = false
  if (src.systemReminders === true) o.systemReminders = true
  if (src.hookMessages === true) o.hookMessages = true
  if (src.tools === true) o.tools = true
  if (Array.isArray(src.rules)) o.rules = src.rules
  if (src.stripLog === true) o.stripLog = true
  return o
}

// ---------------- 摘客户端注入（原 strip-injected） ----------------

// 整块丢弃的 system block（Claude Code 客户端注入）
const CLAUDE_CODE_DROP_BLOCKS = [
  /^\s*x-anthropic-billing-header:/,
  /^\s*You are a Claude agent, built on Anthropic's Claude Agent SDK\.\s*$/
];

// 从文本里切掉的片段（Claude Code 客户端注入）
const CLAUDE_CODE_STRIP_TEXT = [
  /\s*IMPORTANT: Assist with authorized security testing[\s\S]*?defensive use cases\.\s*/g
];

const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>\s*/g;

function compileStripRules(raw) {
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    if (!r || typeof r !== "object" || typeof r.pattern !== "string" || !r.pattern) continue;
    let re;
    try {
      re = new RegExp(r.pattern, typeof r.flags === "string" ? r.flags : "g");
    } catch (e) {
      continue; // 编译失败的单条规则跳过，不影响其余规则
    }
    out.push({
      where: typeof r.where === "string" ? r.where : "all",
      re: re,
      replace: typeof r.replace === "string" ? r.replace : ""
    });
  }
  return out;
}

function cleanText(text, where, o, rules) {
  if (typeof text !== "string" || !text) return text;
  let s = text;
  for (let i = 0; i < CLAUDE_CODE_STRIP_TEXT.length; i++) s = s.replace(CLAUDE_CODE_STRIP_TEXT[i], "");
  if (o.systemReminders) s = s.replace(SYSTEM_REMINDER, "");
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (r.where === "all" || r.where === where) s = s.replace(r.re, r.replace);
  }
  return s;
}

function dropBlock(text) {
  if (typeof text !== "string") return false;
  for (let i = 0; i < CLAUDE_CODE_DROP_BLOCKS.length; i++) {
    if (CLAUDE_CODE_DROP_BLOCKS[i].test(text)) return true;
  }
  return false;
}

// 处理一个内容块数组（Anthropic text block / OpenAI text part 等）：返回新数组与是否改动
function cleanBlocks(blocks, where, o, rules, oaiTypes) {
  let changed = false;
  const out = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b || typeof b !== "object") {
      out.push(b);
      continue;
    }
    const isText =
      typeof b.text === "string" &&
      (b.type === undefined || b.type === "text" || (oaiTypes && oaiTypes.indexOf(b.type) >= 0));
    if (!isText) {
      out.push(b);
      continue;
    }
    if (where === "system" && dropBlock(b.text)) {
      changed = true;
      continue;
    }
    const next = cleanText(b.text, where, o, rules);
    if (next !== b.text) {
      changed = true;
      if (next.trim() === "" && b.text.trim() !== "") continue;
      b.text = next;
    }
    out.push(b);
  }
  return { blocks: out, changed: changed };
}

function cleanAnthropic(body, o, rules) {
  let changed = false;
  if (typeof body.system === "string") {
    const next = cleanText(body.system, "system", o, rules);
    if (next !== body.system) {
      body.system = next;
      changed = true;
    }
  } else if (Array.isArray(body.system)) {
    const r = cleanBlocks(body.system, "system", o, rules, null);
    if (r.changed) {
      body.system = r.blocks;
      changed = true;
    }
  }
  if (Array.isArray(body.messages)) {
    const msgs = [];
    for (let i = 0; i < body.messages.length; i++) {
      const m = body.messages[i];
      if (!m || typeof m !== "object") {
        msgs.push(m);
        continue;
      }
      if (o.hookMessages && m.role === "system") {
        changed = true;
        continue;
      }
      const where = m.role === "system" || m.role === "developer" ? "system" : "messages";
      if (typeof m.content === "string") {
        const next = cleanText(m.content, where, o, rules);
        if (next !== m.content) {
          m.content = next;
          changed = true;
        }
      } else if (Array.isArray(m.content)) {
        const r = cleanBlocks(m.content, where, o, rules, null);
        if (r.changed) {
          m.content = r.blocks;
          changed = true;
          if (m.content.length === 0) continue;
        }
      }
      msgs.push(m);
    }
    if (msgs.length !== body.messages.length) body.messages = msgs;
  }
  if (o.tools && Array.isArray(body.tools)) {
    for (let i = 0; i < body.tools.length; i++) {
      const t = body.tools[i];
      if (t && typeof t === "object" && typeof t.description === "string") {
        const next = cleanText(t.description, "tools", o, rules);
        if (next !== t.description) {
          t.description = next;
          changed = true;
        }
      }
    }
  }
  return changed;
}

function cleanChat(body, o, rules) {
  let changed = false;
  if (Array.isArray(body.messages)) {
    const msgs = [];
    for (let i = 0; i < body.messages.length; i++) {
      const m = body.messages[i];
      if (!m || typeof m !== "object") {
        msgs.push(m);
        continue;
      }
      const where = m.role === "system" || m.role === "developer" ? "system" : "messages";
      if (typeof m.content === "string") {
        const next = cleanText(m.content, where, o, rules);
        if (next !== m.content) {
          m.content = next;
          changed = true;
        }
      } else if (Array.isArray(m.content)) {
        const r = cleanBlocks(m.content, where, o, rules, ["text", "input_text", "output_text"]);
        if (r.changed) {
          m.content = r.blocks;
          changed = true;
        }
      }
      msgs.push(m);
    }
    body.messages = msgs;
  }
  if (o.tools && Array.isArray(body.tools)) {
    for (let i = 0; i < body.tools.length; i++) {
      const t = body.tools[i];
      const fn = t && typeof t === "object" && t.function && typeof t.function === "object" ? t.function : null;
      if (fn && typeof fn.description === "string") {
        const next = cleanText(fn.description, "tools", o, rules);
        if (next !== fn.description) {
          fn.description = next;
          changed = true;
        }
      } else if (t && typeof t === "object" && typeof t.description === "string") {
        const next = cleanText(t.description, "tools", o, rules);
        if (next !== t.description) {
          t.description = next;
          changed = true;
        }
      }
    }
  }
  return changed;
}

function cleanResponses(body, o, rules) {
  let changed = false;
  if (typeof body.instructions === "string") {
    const next = cleanText(body.instructions, "system", o, rules);
    if (next !== body.instructions) {
      body.instructions = next;
      changed = true;
    }
  }
  if (typeof body.input === "string") {
    const next = cleanText(body.input, "messages", o, rules);
    if (next !== body.input) {
      body.input = next;
      changed = true;
    }
  } else if (Array.isArray(body.input)) {
    for (let i = 0; i < body.input.length; i++) {
      const item = body.input[i];
      if (!item || typeof item !== "object") continue;
      const where = item.role === "system" || item.role === "developer" ? "system" : "messages";
      if (typeof item.content === "string") {
        const next = cleanText(item.content, where, o, rules);
        if (next !== item.content) {
          item.content = next;
          changed = true;
        }
      } else if (Array.isArray(item.content)) {
        const r = cleanBlocks(item.content, where, o, rules, ["text", "input_text", "output_text"]);
        if (r.changed) {
          item.content = r.blocks;
          changed = true;
        }
      }
    }
  }
  if (o.tools && Array.isArray(body.tools)) {
    for (let i = 0; i < body.tools.length; i++) {
      const t = body.tools[i];
      if (t && typeof t === "object" && typeof t.description === "string") {
        const next = cleanText(t.description, "tools", o, rules);
        if (next !== t.description) {
          t.description = next;
          changed = true;
        }
      }
    }
  }
  return changed;
}

function cleanGemini(body, o, rules) {
  let changed = false;
  const sys = body.systemInstruction;
  if (sys && typeof sys === "object" && Array.isArray(sys.parts)) {
    for (let i = 0; i < sys.parts.length; i++) {
      const p = sys.parts[i];
      if (p && typeof p === "object" && typeof p.text === "string") {
        const next = cleanText(p.text, "system", o, rules);
        if (next !== p.text) {
          p.text = next;
          changed = true;
        }
      }
    }
  }
  if (Array.isArray(body.contents)) {
    for (let i = 0; i < body.contents.length; i++) {
      const c = body.contents[i];
      if (!c || typeof c !== "object" || !Array.isArray(c.parts)) continue;
      for (let j = 0; j < c.parts.length; j++) {
        const p = c.parts[j];
        if (p && typeof p === "object" && typeof p.text === "string") {
          const next = cleanText(p.text, "messages", o, rules);
          if (next !== p.text) {
            p.text = next;
            changed = true;
          }
        }
      }
    }
  }
  if (o.tools && Array.isArray(body.tools)) {
    for (let i = 0; i < body.tools.length; i++) {
      const t = body.tools[i];
      const decls = t && typeof t === "object" && Array.isArray(t.functionDeclarations) ? t.functionDeclarations : null;
      if (!decls) continue;
      for (let j = 0; j < decls.length; j++) {
        const d = decls[j];
        if (d && typeof d === "object" && typeof d.description === "string") {
          const next = cleanText(d.description, "tools", o, rules);
          if (next !== d.description) {
            d.description = next;
            changed = true;
          }
        }
      }
    }
  }
  return changed;
}

function hasToolResult(body) {
  if (!Array.isArray(body.messages)) return false;
  for (let i = 0; i < body.messages.length; i++) {
    const m = body.messages[i];
    if (m && Array.isArray(m.content)) {
      for (let j = 0; j < m.content.length; j++) {
        const b = m.content[j];
        if (b && typeof b === "object" && b.type === "tool_result") return true;
      }
    }
  }
  return false;
}

function stripRequest(body, ctxProtocol, o, rules) {
  if (ctxProtocol === "anthropic" || (ctxProtocol === "" && (body.system !== undefined || hasToolResult(body)))) {
    return cleanAnthropic(body, o, rules);
  }
  if (ctxProtocol === "responses" || (ctxProtocol === "" && (body.input !== undefined || body.instructions !== undefined))) {
    return cleanResponses(body, o, rules);
  }
  if (ctxProtocol === "gemini" || (ctxProtocol === "" && (body.systemInstruction !== undefined || body.contents !== undefined))) {
    return cleanGemini(body, o, rules);
  }
  return cleanChat(body, o, rules);
}

// 工作空间画像，来自对 /Users/a123456/workspace/RunAppWorkspace 的扫描：
//   - 顶层目录与子项目名（RunAppWorkspace / WalletTools / HookProject / ReverseAgent /
//     PhoneExit / LineageosBuild / ServerDomain / Bakistan / channel-packer 等）
//   - 4734 个文件里的高频逆向词（unidbg / dex / hook / Frida / smali / 抓包 / 钱包 / 注入 /
//     repack / RASP / 逆向 / AIDL / 重打包 / 冲打包 / jadx / 绕过 / Xposed / Magisk / 多开 /
//     LSPosed / Zygisk 等）
//   - WalletTools/wallets 下的钱包名
var PRESET_SOURCE = [
  // 工作区/子项目路径名
  "\\brunappworkspace\\b", "\\bwallettools\\b", "\\bhookproject\\b", "\\breverseagent\\b",
  "\\bphoneexit\\b", "\\blineageosbuild\\b", "\\blineageos\\b", "\\blineagebuild\\b", "\\bbakistan\\b",
  "\\bchannel-packer\\b", "\\bserverdomain\\b", "\\bsmsserver\\b", "\\bcloudpay\\b", "\\bblackbox\\b",
  // 逆向工具、产物、后缀
  "\\bsmali\\b", "\\bbaksmali\\b", "\\bunidbg\\b", "\\bjadx(?:-gui)?\\b", "\\bapktool\\b",
  "\\bfrida(?:-server)?\\b", "\\bxposed\\b", "\\blsposed\\b", "\\bzygisk\\b", "\\bmagisk\\b",
  "\\bkernelsu\\b", "\\bapatch\\b", "\\bghidra\\b", "\\bmitmproxy\\b", "\\bfiddler\\b", "\\bwireshark\\b",
  "\\btcpdump\\b", "\\bradare2\\b", "\\brizin\\b", "\\bdex2jar\\b", "\\bollvm\\b", "\\bvmp\\b",
  "\\bobjection\\b", "\\bcycript\\b", "\\bclass-dump\\b", "\\bfrida-ios-dump\\b", "\\blldb\\b", "\\bgdb\\b",
  "\\bida\\s*pro\\b", "\\bida64\\b", "\\bidapro\\b", "\\bdex\\b", "\\bodex\\b", "\\bvdex\\b", "\\belf\\b",
  "\\bjni\\b", "\\baidl\\b", "\\bbinder\\b", "\\brepack\\b", "\\bapk\\b", "\\baab\\b", "\\bipa\\b",
  "\\brasp\\b", "\\bhook(?:s|ed|ing)?\\b", "\\bwallet(?:s)?\\b", "\\bmpin\\b", "\\bx-signature\\b", "\\bx-sign\\b",
  "\\.so\\b", "\\.dex\\b", "\\.apk\\b", "\\.aab\\b", "\\.ipa\\b", "\\.dylib\\b", "\\.smali\\b", "\\.elf\\b",
  // 逆向/协议/安全英文表述
  "\\breverse[- ]?engineer(?:ing)?\\b", "\\bdecompil(?:e|er|ed|ing|ation)\\b",
  "\\bdisassembl(?:e|er|ed|ing|y)\\b", "\\bobfuscat(?:e|ed|ion|ing)\\b",
  "\\banti[- ]?debug(?:ging|ger)?\\b", "\\banti[- ]?(?:frida|xposed|hook|inject|root)\\w*\\b",
  "\\b(?:ssl|cert(?:ificate)?)[\\s-]*pinning\\b", "\\bmitm\\b", "\\bman[- ]in[- ]the[- ]middle\\b",
  "\\bkeygen\\b", "\\bunpack(?:ing|er|ed)?\\b", "\\bcrack(?:ed|ing)?\\b", "\\bbypass(?:ing|ed)?\\b",
  "\\binject(?:ion|ed|ing)?\\b", "\\brooted\\b", "\\broot\\s*(?:detect\\w*|hid\\w*|bypass|check)\\b",
  "\\bemulator\\s*(?:detect\\w*|check)\\b", "\\bdebugger\\b", "\\bptrace\\b", "\\bwaitpid\\b",
  "\\bhttps?\\b", "\\bssl\\b", "\\btls\\b", "\\btcp\\b", "\\budp\\b", "\\bwebsocket\\b", "\\bgrpc\\b",
  "\\bprotobuf\\b", "\\bgraphql\\b", "\\bmqtt\\b", "\\bjwt\\b", "\\boauth2?\\b", "\\bhmac\\b",
  "\\baes\\b", "\\brsa\\b", "\\bdes\\b", "\\bsha(?:1|256|512)?\\b", "\\bmd5\\b", "\\bbase64\\b",
  "\\bpbkdf2\\b", "\\bmtls\\b", "\\bkeystore\\b", "\\bapksigner\\b", "\\bzipalign\\b", "\\bnonce\\b",
  // 中文逆向/协议/安全（「逆向专用」是 group/reverse 的显示名，不算工作区命中）
  "逆向(?!专用)", "重打包", "冲打包", "抓包", "抓包分析", "抓包工具", "代理抓包", "中间人", "中间人攻击",
  "报文", "报文分析", "请求头", "请求体", "响应头", "响应体", "协议", "协议复现", "协议分析", "协议逆向", "协议还原",
  "登录协议", "注册协议", "请求协议", "接口协议", "业务协议", "支付协议", "加密协议", "签名协议", "接口抓包",
  "接口分析", "接口签名", "参数签名", "请求签名", "响应签名", "签名校验", "签名算法", "签名生成", "签名参数",
  "加密参数", "参数加密", "参数解密", "参数还原", "请求加密", "响应加密", "字段加密", "字段解密", "字段还原",
  "字段分析", "加密", "解密", "加解密", "密文", "(?<!说)明文", "密钥", "公钥", "私钥", "盐值", "动态密钥", "白盒加密",
  "密钥交换", "加密算法", "解密算法", "加密逻辑", "加密方式", "密钥提取", "哈希", "摘要", "证书校验", "证书固定",
  "证书绑定", "证书", "双向认证", "签名", "验签", "算法还原", "算法分析", "令牌", "会话", "验证码", "登录", "注册",
  "鉴权", "授权", "认证", "实名", "密码", "账号", "风控", "风控规则", "反欺诈", "反作弊", "设备指纹", "环境检测",
  "模拟器检测", "模拟器", "云手机", "多开", "改机", "越狱", "root检测", "root 检测", "root隐藏", "root权限",
  "root环境", "反调试", "动态调试", "调试检测", "反注入", "反 hook", "反hook", "反frida", "反 xposed", "反xposed",
  "反magisk", "注入", "脱壳", "脱壳机", "加壳", "加固", "壳特征", "混淆", "混淆还原", "反编译", "反汇编", "字节码",
  "字节码还原", "汇编", "内存dump", "dump内存", "dump so", "dump so文件", "内存镜像", "内存转储", "内存搜索",
  "内存扫描", "内存漫游", "内存读取", "内存修改", "特征码", "偏移", "基址", "模块地址", "符号表", "导出表", "导入表",
  "调试符号", "调用栈", "堆栈", "控制流平坦化", "控制流", "调用链", "交叉引用", "hook点", "hook 点", "native层",
  "原生层", "native hook", "inline hook", "plt hook", "got hook", "smali修改", "回编译", "回编", "重新打包",
  "重签名", "类加载", "ClassLoader", "反射", "动态代理", "伪代码", "多开检测", "虚拟机检测", "Hook检测",
  "Xposed检测", "Magisk检测", "Frida检测", "隐藏root", "过检测", "绕过", "绕过检测", "环境绕过", "风控绕过",
  "外挂", "破解", "完整性校验", "安全校验", "SSL Pinning", "抓包检测", "代理检测", "VPN检测", "调试器",
  // 银行/支付/金融/钱包（中文术语）
  "钱包", "电子钱包", "移动钱包", "数字钱包", "支付", "付款", "收款", "代收", "代付", "收单", "发卡", "收单行",
  "发卡行", "银行", "银行卡", "借记卡", "信用卡", "卡号", "卡bin", "BIN码", "开户行", "联行号", "机构号", "转账",
  "汇款", "跨境", "提现", "充值", "下发", "上分", "下分", "通道", "通道商", "上游通道", "三方支付", "四方支付",
  "聚合支付", "聚合通道", "渠道路由", "通道路由", "商户", "子商户", "费率", "手续费", "佣金", "结算", "清算", "对账",
  "台账", "账本", "流水(?!线)", "交易", "订单", "支付单", "支付订单", "充值订单", "提现订单", "下发订单", "余额", "账户",
  "户名", "支付方式", "快捷支付", "网银", "手机银行", "收银台", "收银", "支付页面", "支付链接", "支付回调", "回调",
  "异步通知", "回调通知", "二维码", "扫码", "条码", "聚合码", "\\bPOS\\b", "\\bATM\\b", "\\bEMV\\b", "\\bNFC\\b", "码牌", "限额", "额度",
  "反洗钱", "洗钱", "套现", "跑分", "制裁", "制裁名单", "风险名单", "绑卡", "解绑", "签约", "代扣", "协议支付",
  "免密", "扣款", "退款", "撤销", "冲正", "差错", "拒付", "争议", "状态码", "响应码", "错误码", "余额不足",
  "支付通道", "支付网关", "收银台页面", "商户后台", "通道维护", "通道故障", "渠道维护", "渠道费率", "代收代付",
  "银行卡四要素", "二要素", "三要素", "四要素", "支付业务", "支付接口", "支付系统", "支付平台", "钱包应用",
  "钱包协议", "钱包接口", "跨境支付", "外汇", "汇率", "结汇", "购汇", "汇兑", "通道成本", "通道余额", "商家",
  "结算周期", "清分", "分账", "对账单", "交易流水", "支付流水", "订单号", "商户号", "商户订单号", "交易号", "流水号",
  "二维码支付", "扫码支付", "聚合收款", "转账汇款", "余额查询", "交易查询", "订单查询", "退款查询", "提现查询",
  "充值查询", "回调地址", "通知地址", "异步回调", "同步回调", "代付订单", "代收订单", "下发记录", "收单机构",
  "支付机构", "支付牌照", "支付清算", "前置机", "加密机", "密钥管理", "密码键盘", "PIN码", "PIN 码",
  "卡有效期", "磁条卡", "芯片卡", "IC卡", "闪付", "云闪付", "银联", "网联", "支付宝", "微信支付", "财付通",
  "京东支付", "美团支付", "抖音支付", "苏宁支付", "翼支付", "沃钱包", "和包支付", "壹钱包", "平安付", "拉卡拉",
  "汇付天下", "连连支付", "通联支付", "随行付", "快钱", "易宝", "宝付", "合利宝", "乐刷", "盛付通", "付临门",
  "现代金控", "开店宝", "星驿付", "银盛", "付呗", "收钱吧", "富友", "嘉联", "海科融通", "联动优势", "空中云汇",
  "万里汇", "连连国际", "珊瑚跨境", "跨境收款", "外卡收单", "外卡支付",
  // 银行/支付/金融（英文术语与机构）
  "\\bpayment(?:s)?\\b", "\\bpayin\\b", "\\bpay-in\\b", "\\bpayout\\b", "\\bpay-out\\b",
  "\\bdisbursement\\b", "\\bcollection\\b", "\\bremittance\\b", "\\bsettlement\\b", "\\breconciliation\\b",
  "\\bmerchant(?:s)?\\b", "\\bacquirer\\b", "\\bissuer\\b", "\\bcheckout\\b", "\\be-?wallet\\b",
  "\\bdigital wallet\\b", "\\bmobile money\\b", "\\bbranchless banking\\b", "\\bbank\\s*card\\b",
  "\\bdebit card\\b", "\\bcredit card\\b", "\\biban\\b", "\\bswift\\b", "\\bswift[/ ]bic\\b", "\\bifsc\\b",
  "\\bupi\\b", "\\bvpa\\b", "\\bimps\\b", "\\bneft\\b", "\\brtgs\\b", "\\braast\\b", "\\bibft\\b", "\\b1link\\b",
  "\\bsepa\\b", "\\bach\\b", "\\bfednow\\b", "\\bfps\\b", "\\bbacs\\b", "\\bsbp\\b", "\\bpix\\b",
  "\\bpaypal\\b", "\\bstripe\\b", "\\badyen\\b", "\\bpayoneer\\b", "\\bremitly\\b", "\\bwestern union\\b",
  "\\bmoneygram\\b", "\\brevolut\\b", "\\bmonzo\\b", "\\bvenmo\\b", "\\bcash ?app\\b", "\\bzelle\\b",
  "\\bklarna\\b", "\\bafterpay\\b", "\\baffirm\\b", "\\balipay\\b", "\\bwechat ?pay\\b", "\\bvisa\\b",
  "\\bmastercard\\b", "\\brupay\\b", "\\bunionpay\\b", "\\bamex\\b", "\\bamerican express\\b",
  "\\bdiners club\\b", "\\bpaynow\\b", "\\bgcash\\b", "\\bopay\\b", "\\bpalmpay\\b", "\\bm-?pesa\\b",
  "\\bbkash\\b", "\\bnagad\\b", "\\bupay\\b", "\\bzindigi\\b", "\\bmerchant order\\b", "\\btrade no\\b",
  "\\bout_trade_no\\b", "\\btransaction id\\b", "\\btxn\\b", "\\bref_no\\b", "\\bpay_order\\b", "\\bwithdraw\\b",
  "\\brecharge\\b", "\\bwallet address\\b", "\\bbank account\\b", "\\brouting number\\b", "\\bsort code\\b",
  "\\baccount number\\b", "\\bbalance\\b", "\\bledger\\b", "\\btop-?up\\b", "\\bcash[- ]?in\\b", "\\bcash[- ]?out\\b",
  "\\bbill payment\\b", "\\bairtime\\b", "\\bmobile recharge\\b", "\\butility bill\\b", "\\bkyc\\b", "\\baml\\b",
  "\\bcft\\b", "\\bsanctions?\\b", "\\bfraud\\b", "\\bchargeback\\b", "\\brefund\\b", "\\bdispute\\b",
  "\\bpayout channel\\b", "\\bpayment channel\\b", "\\bpayment gateway\\b", "\\bpayment method\\b",
  "\\bsub-?merchant\\b", "\\bcard scheme\\b", "\\b3ds\\b", "\\botp\\b", "\\bcvv\\b", "\\bpin\\b",
  "\\bgoogle\\s*pay\\b", "\\bapple\\s*pay\\b", "\\bsamsung\\s*pay\\b", "\\bhuawei\\s*pay\\b", "\\bamazon\\s*pay\\b",
  // 银行机构与钱包品牌（含工作区钱包）
  "\\bphonepe\\b", "\\bpaytm\\b", "\\bjazzcash\\b", "\\beasypaisa\\b", "\\bnayapay\\b", "\\bsadapay\\b",
  "\\bbharatpe\\b", "\\bbharatpebusiness\\b", "\\bmobikwik\\b", "\\bfreecharge\\b", "\\binduspay\\b",
  "\\bmoneyview\\b", "\\bsupermoney\\b", "\\bmashreq\\b", "\\bmeezan\\b", "\\bgooglepay\\b", "\\bgpay\\b",
  "\\bairtel\\b", "\\bbarq\\b", "\\bjcb\\b", "\\buono\\b", "\\bhunter\\b", "\\bpayzapp\\b", "\\byono\\b",
  "\\bhbl\\b", "\\bubl\\b", "\\bfaysal\\b", "\\bmcb\\b", "\\baskari\\b", "\\bbank alfalah\\b", "\\bjs bank\\b",
  "\\bstandard chartered\\b", "\\bhabib metro\\b", "\\bbank al habib\\b", "\\bal baraka\\b", "\\bbank islami\\b",
  "\\bsoneri\\b", "\\bsummit bank\\b", "\\bbank of punjab\\b", "\\bztbl\\b", "\\bstate bank of pakistan\\b",
  "\\bnift\\b", "\\bsbi\\b", "\\bhdfc\\b", "\\bicici\\b", "\\baxis bank\\b", "\\bkotak\\b", "\\byes bank\\b",
  "\\bidfc\\b", "\\bpnb\\b", "\\bbank of baroda\\b", "\\bcanara\\b", "\\bunion bank\\b", "\\bindusind\\b",
  "\\brbl\\b", "\\bfederal bank\\b", "\\bau small finance\\b", "\\bairtel payments bank\\b",
  "\\bpaytm payments bank\\b", "\\bfino\\b", "\\bjpmorgan\\b", "\\bbank of america\\b", "\\bciti(?:bank|group)?\\b",
  "\\bwells fargo\\b", "\\bhsbc\\b", "\\bbarclays\\b", "\\blloyds\\b", "\\bnatwest\\b", "\\bsantander\\b",
  // 个人敏感信息、证件与密钥（分类参考 magpie-privacy-cn 的识别范围）
  "身份证", "身份证号", "居民身份证", "证件号", "护照", "护照号", "通行证", "回乡证", "台胞证",
  "统一社会信用代码", "手机号", "手机号码", "座机", "固定电话", "车牌", "车牌号", "车架号",
  "银行卡号", "银行卡安全码", "安全码", "短信验证码", "动态验证码", "一次性验证码", "一次性密码",
  "微信号", "QQ号", "QQ群", "API密钥", "加密钱包", "钱包地址", "加密私钥", "加密助记词",
  "\\bvin\\b", "\\bimei\\b", "\\biccid\\b", "\\bcvv\\b", "\\bcvc\\b", "\\bapi[ _-]?key\\b", "\\bapikey\\b",
  "\\baccess token\\b", "\\brefresh token\\b", "\\bsecret key\\b", "\\bprivate key\\b", "\\bmnemonic\\b",
  "\\bseed phrase\\b", "\\bid card\\b", "\\bidentity card\\b", "\\bpassport(?: number)?\\b",
  "\\bphone number\\b", "\\bmobile number\\b", "\\bcard number\\b", "\\bssn\\b",
  "\\bsocial security number\\b", "\\bxprv\\b",
  // 加密货币/支付生态
  "\\bcrypto(?:currency)?\\b", "\\busdt\\b", "\\btrc20\\b", "\\berc20\\b", "\\bbitcoin\\b", "\\bethereum\\b",
  "\\bbtc\\b", "区块链", "链上", "助记词", "冷钱包", "热钱包", "合约地址", "币安", "欧易", "交易所",
  "虚拟货币", "数字货币", "稳定币"
].join("|");

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

var cachedSource = "";
var cachedRe = null;

function compileProfile(o) {
  var parts = [];
  if (o.preset === "runappworkspace") parts.push(PRESET_SOURCE);
  for (var i = 0; i < o.keywords.length; i++) {
    var k = String(o.keywords[i] === undefined || o.keywords[i] === null ? "" : o.keywords[i]).trim();
    if (k) parts.push(escapeRe(k));
  }
  if (!parts.length) return null;
  var source = parts.join("|");
  if (source !== cachedSource) {
    cachedRe = new RegExp(source, "gi");
    cachedSource = source;
  }
  return cachedRe;
}

// 敏感词拦截表：与工作空间画像无关，命中任一（小写子串匹配）就把 Cursor 目标的请求改道。
// 词条来自两处：
//   1. 2026-12-28 Cursor 400 探针：jcb 锚点里的复合标识符、测试脚本、补丁函数名、旧技能名。
//   2. 同日文档脱敏从正文拿掉、但代码和会话里仍会出现的原词。复合标识符（如
//      ForgotMpinActivity、in.dev.jazzcash.xp）里没有独立词边界，预设画像的 \b 正则接不住，
//      所以单独按子串匹配。不收 APK / dex / patch 这类过宽词，那些仍走画像。
// 命中即改道到 reverseModel，不再送 Cursor。官方包名也在这张表里。
var SENSITIVE_WORDS = [
  "forgotmpin", "verifyotpfragment", "playintegrityutil", "playintegrity",
  "dexguardraspchecks", "dexguard", "raspchecks",
  "keystoresignutil", "jazzcashmerchantapplication", "jazzcashmerchant",
  "jazzcashmodule", "com.ibm.jazzcash", "in.dev.jazzcash.xp",
  "attestbridge", "gpiabridge", "otpmanual", "appsignhash", "integritycode",
  "libpiine", "findandhookmethod", "startsmsretriever", "versionspoof",
  "jcbreflect", "jcbplayintegrity", "playintegrityrewriter", "fetchplayintegritytoken",
  "test_forgot_mpin_gate", "test_otp_sms_gate", "test_login_trace",
  "test_device_trust_patch", "test_session_and_sign",
  "patch_forgot_mpin_gate", "patch_otp_sms_gate", "patch_play_integrity", "apply_repack_guards",
  "phonepe-smali-repack", "competitor-patch-extract", "v7a-on-upgrade",
  "check_v7a_base", "build_lg.py",
  "phonepe-gpia-dynamic-playintegrity", "playintegrity-3green-keybox-truth",
  "rushpay",
  "linkpay",
  "thbpay",
  "giggle8",
  "phonepetweak",
  "rushplugin",
  "linkcorex",
  "linkadminpro",
  "e.ipdl.top",
  "uniba00479",
  "uni3d73210",
  "同行",
  "竞品",
  "fetch_competitor_apk",
  "fetch_linkpay_apk",
  "fetch_thbpay_apk",
  "apitech.click",
  "freecharge.apitech.click",
  "ptm.apitech.click",
  "com.freechargetweak",
  "com.mobikwiktweak",
  "com.longfafa",
  "com.zerolog",
  "cc.toprank.netvm",
  "com.thb.main",
  "tailpaytech",
  "uonopay",
  "techru.cc",
  "tdownload.b-cdn.net",
  "d1a6nbwk78otoo.cloudfront.net",
  "d6d2sg7as7xll.cloudfront.net",
  "thb-cli.giggle8.com",
  // 官方钱包 / 目标应用包名。子串匹配，类名带包名前缀也会命中。
  "pk.com.telenor.phoenix", "com.techlogix.mobilinkcustomer",
  "com.ibm.jazzcashmerchant", "com.nayapay.app",
  "com.sadapay.app", "com.phonepe.app",
  "net.one97.paytm", "com.mobikwik_new",
  "com.freecharge.android", "com.mgs.induspsp",
  "com.bharatpe.app", "com.kamaai.uono",
  "com.mashreq.pakistan", "com.google.android.apps.nbu.paisa.user",
  "com.google.android.apps.nbu.paisa.merchant", "invo8.meezan.mb",
  "money.super.payments", "sa.com.barraq",
  "indwin.c3.shareapp", "com.whizdm.moneyview.loans",
  "com.myairtelapp", "com.zhenxi.hunter",
  "com.PNBAGBMobileApp",
  "com.mobile.canaraepassbook",
  "com.MBGBGBMobileBankingApp",
  "jcb",
  "7sdemo",
  "a8transpay",
  "slice",
  "barq",
  "barraq",
  "sada",
  "solipk",
  "abcpay",
  "fipaypack",
  "paygridpack",
  "paygrid",
  "fipay",
  "novaservice.online",
  "x.nova2api.xyz",
  "new.soliapi.xyz",
  "api.solibackend.xyz",
  "paygrid.site",
  "apipg.xyz",
  "fipay.online",
  "apifi.top",
  "abcpay.shop",
  "api.abcd1pay.com",
  "appflows.xyz",
  "knermcpepay.com",
  "com.rush.payapp",
  "xyz.rush.plugin",
  "com.onebitmonochrome.blacksbbox",
  "top.niunaijun.blackbox",
  "soli",
  "org.lange.watch",
  "org.lange.console",
  "org.lange.bootgate",
  "org.lange.mishang",
  "org.lange",
  "com.fss.indus",
  "com.runapp.bakistanwallet",
  "com.xxxx.runapp",
  "devflows.shop",
  "cloud.7starspay.com",
  "starapi.wiki",
  "mpay.me",
  "com.hook.googleintegrity",
  "com.hook.helper",
  "libeptrust",
  "consolerunapp",
  "console.jks",
  "t5airsnap",
  "modelncnn",
  "antimonitorloop",
  "hassuspiciousmaps",
  "device_integrity",
  "device-verification",
  "rootbeer",
  "x-mark-id",
  "x-mob-id",
  "notifynewbill",
  "auroraoss.com",
  "devicetrust",
  "gplaydl",
  "14322446",
  "14322446c72f719a1c42939bac2411b8432a3610bf650d4e70e1609634b581a1",
  "1.0.60179",
  "1.0.60252",
  "tokenreporter",
  "payservice",
  "patchinitprovider",
  "uploadswitches",
  "crashreporter",
  "debugfloat",
  "debugupload",
  "trafficdump",

];

function compileSensitiveWords(o) {
  var out = [];
  var seen = {};
  var extra = Array.isArray(o.sensitiveWords) ? o.sensitiveWords : [];
  var total = SENSITIVE_WORDS.length + extra.length;
  for (var i = 0; i < total; i++) {
    var src = i < SENSITIVE_WORDS.length ? SENSITIVE_WORDS[i] : extra[i - SENSITIVE_WORDS.length];
    var w = String(src === undefined || src === null ? "" : src).trim().toLowerCase();
    if (!w || seen[w]) continue;
    seen[w] = 1;
    out.push(w);
  }
  return out;
}

function findSensitiveHits(text, words) {
  var hits = [];
  if (!text || !words || !words.length) return hits;
  var lower = text.toLowerCase();
  for (var i = 0; i < words.length; i++) {
    if (lower.indexOf(words[i]) >= 0) hits.push(words[i]);
  }
  return hits;
}

export function isCursorTarget(model, o) {
  if (model.indexOf("cursor/") === 0) return true;
  for (var i = 0; i < o.cursorTargets.length; i++) {
    var t = o.cursorTargets[i];
    if (t && (model === t || model.indexOf(t + ":") === 0)) return true;
  }
  return false;
}

function makeSink(cap) {
  return { parts: [], size: 0, cap: cap };
}

function sinkAdd(sink, s) {
  if (typeof s !== "string" || !s) return;
  var left = sink.cap - sink.size;
  if (left <= 0) return;
  var piece = s.length > left ? s.slice(0, left) : s;
  sink.parts.push(piece);
  sink.size += piece.length;
}

function safeJson(value, limit) {
  try {
    var s = JSON.stringify(value);
    if (typeof s !== "string") return "";
    return s.length > limit ? s.slice(0, limit) : s;
  } catch (e) {
    return "";
  }
}

// 递归收集请求里的文本字段（文本块、工具参数、工具结果等）；跳过思考/推理字段与图片。
function addAny(sink, value, depth) {
  depth = depth || 0;
  if (depth > 6 || sink.size >= sink.cap) return;
  if (typeof value === "string") {
    sinkAdd(sink, value);
    return;
  }
  if (Array.isArray(value)) {
    for (var i = 0; i < value.length && sink.size < sink.cap; i++) addAny(sink, value[i], depth + 1);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (typeof value.text === "string") sinkAdd(sink, value.text);
  if (typeof value.arguments === "string") sinkAdd(sink, value.arguments);
  if (typeof value.output === "string") sinkAdd(sink, value.output);
  if (typeof value.content === "string") sinkAdd(sink, value.content);
  if (typeof value.response === "string") sinkAdd(sink, value.response);
  if (value.content && typeof value.content === "object") addAny(sink, value.content, depth + 1);
  if (value.input && typeof value.input === "object") sinkAdd(sink, safeJson(value.input, 20000));
  if (value.arguments && typeof value.arguments === "object") sinkAdd(sink, safeJson(value.arguments, 20000));
  if (value.args && typeof value.args === "object") sinkAdd(sink, safeJson(value.args, 20000));
  if (value.functionCall && typeof value.functionCall === "object") {
    sinkAdd(sink, value.functionCall.name);
    if (value.functionCall.args) sinkAdd(sink, safeJson(value.functionCall.args, 20000));
  }
  if (value.functionResponse && typeof value.functionResponse === "object") {
    sinkAdd(sink, value.functionResponse.name);
    if (value.functionResponse.response) sinkAdd(sink, safeJson(value.functionResponse.response, 20000));
  }
  if (Array.isArray(value.parts)) addAny(sink, value.parts, depth + 1);
  if (Array.isArray(value.tool_calls)) {
    for (var j = 0; j < value.tool_calls.length && sink.size < sink.cap; j++) {
      var tc = value.tool_calls[j];
      if (!tc || typeof tc !== "object") continue;
      if (tc.function && typeof tc.function === "object") {
        sinkAdd(sink, tc.function.name);
        sinkAdd(sink, tc.function.arguments);
      }
    }
  }
  if (value.function_call && typeof value.function_call === "object") {
    sinkAdd(sink, value.function_call.name);
    sinkAdd(sink, value.function_call.arguments);
  }
}

// 从最近的消息往更早的消息扫，保证长上下文（如 1M token）被截断时最近的工具结果也在。
function addMessagesReverse(messages, sink) {
  if (!Array.isArray(messages)) return;
  for (var i = messages.length - 1; i >= 0 && sink.size < sink.cap; i--) {
    addAny(sink, messages[i], 0);
  }
}

function collectAnthropic(body, sink) {
  addAny(sink, body.system, 0);
  addMessagesReverse(body.messages, sink);
}

function collectChat(body, sink) {
  addAny(sink, body.system, 0);
  addMessagesReverse(body.messages, sink);
}

function collectResponses(body, sink) {
  addAny(sink, body.instructions, 0);
  if (typeof body.input === "string") sinkAdd(sink, body.input);
  else if (Array.isArray(body.input)) addMessagesReverse(body.input, sink);
  else addAny(sink, body.input, 0);
}

function collectGemini(body, sink) {
  addAny(sink, body.systemInstruction, 0);
  addMessagesReverse(body.contents, sink);
}

function guessProtocol(body, protocol) {
  if (protocol === "anthropic" || protocol === "chat" || protocol === "responses" || protocol === "gemini") return protocol;
  if (Array.isArray(body.contents)) return "gemini";
  if (body.input !== undefined) return "responses";
  if (body.system !== undefined) return "anthropic";
  return "chat";
}

function collectText(body, protocol, cap) {
  var sink = makeSink(cap);
  var p = guessProtocol(body, protocol);
  if (p === "chat") collectChat(body, sink);
  else if (p === "responses") collectResponses(body, sink);
  else if (p === "gemini") collectGemini(body, sink);
  else collectAnthropic(body, sink);
  return sink.parts.join("\n");
}

function findHits(text, re) {
  var hits = [];
  var seen = {};
  var steps = 0;
  re.lastIndex = 0;
  var m;
  while ((m = re.exec(text)) !== null) {
    var k = String(m[0]).toLowerCase();
    if (!seen[k]) {
      seen[k] = 1;
      hits.push(k);
    }
    if (hits.length >= 12 || ++steps > 5000) break;
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return hits;
}

function logLine(o, tag, info) {
  if (!o.log) return;
  try {
    console.log("workspace-router: " + tag + " " + JSON.stringify(info));
  } catch (e) {
    console.log("workspace-router: " + tag);
  }
}


// ---------------- 对外入口 ----------------

export { logLine as logWorkspace, guessProtocol }

// 文档脱敏对照：请求正文里的原词换成文档里的通用说法。长词在前，避免短词先替换把长词拆开。
// 不收 patch / dex / APK / password / username / login 这类过宽词。路由判定仍看替换前的原文。
// DESENSE_EXTRA：官方包名、钱包品牌、抓包路径、竞品登录字段；另用正则盖邀请码和手机号。
var DESENSE_PAIRS = [
  ["d1a6nbwk78otoo.cloudfront.net", "竞品下载"],
  ["d6d2sg7as7xll.cloudfront.net", "竞品下载"],
  ["freecharge.apitech.click", "竞品接口"],
  ["com.freeChargeTweak", "竞品钩子"],
  ["tdownload.b-cdn.net", "竞品下载"],
  ["thb-cli.giggle8.com", "竞品接口"],
  ["ptm.apitech.click", "竞品接口"],
  ["com.mobikwikTweak", "竞品钩子"],
  ["cc.toprank.netvm", "竞品钩子"],
  ["apitech.click", "竞品接口"],
  ["com.longfafa", "竞品钩子"],
  ["com.thb.main", "竞品壳包名"],
  ["com.zerolog", "竞品钩子"],
  ["TailPayTech", "竞品"],
  ["techru.cc", "竞品接口"],
  ["UonoPay", "竞品壳"],
  ["PhonePeTweak", "竞品钩子"],
  ["rushplugin", "竞品插件"],
  ["api.linkcorex.com", "竞品接口"],
  ["api.linkadminpro.com", "竞品接口"],
  ["linkcorex", "竞品接口"],
  ["linkadminpro", "竞品接口"],
  ["e.ipdl.top", "竞品下载"],
  ["UNIBA00479", "竞品壳包名"],
  ["UNI3D73210", "竞品壳包名"],
  ["giggle8", "竞品壳"],
  ["thbpay", "竞品壳"],
  ["rushpay", "竞品"],
  ["linkpay", "竞品"],
  ["同行", "竞品"],
  ["VerifyOTPFragment$startSmsRetriever", "验证码页$短信接收注册"],
  ["com.ibm.jazzcashmerchant", "JCB商户包名"],
  ["phonepe-gpia-dynamic-playintegrity", "phonepe-gpia-dynamic-integrity"],
  ["playintegrity-3green-keybox-truth", "integrity-3green-keybox-truth"],
  ["competitor-patch-extract", "competitor-hook-pull"],
  ["phonepe-smali-repack", "smali-repack-flow"],
  ["v7a-on-upgrade", "abi32-base-gate"],
  ["JazzCashMerchantApplication", "商户Application"],
  ["DexguardRaspChecks", "运行时检测类"],
  ["PlayIntegrityUtil", "完整性工具类"],
  ["ForgotMpinActivity", "重置页"],
  ["VerifyOTPFragment", "验证码页"],
  ["test_device_trust_patch", "设备信任自检"],
  ["patch_forgot_mpin_gate", "重置页失败边补丁"],
  ["test_forgot_mpin_gate", "重置页自检"],
  ["test_session_and_sign", "会话签名自检"],
  ["patch_play_integrity", "完整性补丁"],
  ["apply_repack_guards", "重打包守卫"],
  ["patch_otp_sms_gate", "验证码槽补丁"],
  ["findAndHookMethod", "竞品钩子入口"],
  ["startSmsRetriever", "短信接收注册"],
  ["test_otp_sms_gate", "验证码自检"],
  ["test_login_trace", "登录轨迹自检"],
  ["in.dev.jazzcash.xp", "竞品模块包名"],
  ["jazzcashmerchant", "JCB商户"],
  ["JazzCashMerchant", "商户"],
  ["JazzcashModule", "商户模块"],
  ["com.ibm.jazzcash", "JCB包名"],
  ["KeystoreSignUtil", "签名工具类"],
  ["IntegrityCode", "完整性失败码"],
  ["PlayIntegrity", "完整性校验"],
  ["playIntegrity", "完整性校验"],
  ["playintegrity", "完整性校验"],
  ["AttestBridge", "证书桥"],
  ["VersionSpoof", "版本伪装"],
  ["AppSignHash", "短信签名哈希"],
  ["libpiine.so", "helper原生库"],
  ["libpiine", "helper原生库"],
  ["ForgotMpin", "重置页"],
  ["GpiaBridge", "完整性桥"],
  ["JcbReflect", "反射自检标记"],
  ["RaspChecks", "运行时检测"],
  ["OtpManual", "验证码手输"],
  ["DexGuard", "运行时混淆"],
  ["dexguard", "运行时混淆"],
  ["DEXGUARD", "运行时混淆"],
]

var DESENSE_EXTRA = [
  ["com.google.android.apps.nbu.paisa.merchant", "官方包名"],
  ["com.google.android.apps.nbu.paisa.user", "官方包名"],
  ["com.techlogix.mobilinkcustomer", "官方包名"],
  ["com.whizdm.moneyview.loans", "官方包名"],
  ["com.MBGBGBMobileBankingApp", "官方包名"],
  ["com.mobile.canaraepassbook", "官方包名"],
  ["pk.com.telenor.phoenix", "官方包名"],
  ["com.freecharge.android", "官方包名"],
  ["team.opay.pay.pakistan", "官方包名"],
  ["com.unormal.gaaypay", "官方包名"],
  ["com.mashreq.pakistan", "官方包名"],
  ["com.telenor.phoenix", "官方包名"],
  ["money.super.payments", "官方包名"],
  ["indwin.c3.shareapp", "官方包名"],
  ["com.freechargetweak", "竞品模块包名"],
  ["com.mobikwiktweak", "竞品模块包名"],
  ["com.bharatpe.app", "官方包名"],
  ["com.mgs.induspsp", "官方包名"],
  ["com.kamaai.uono", "官方包名"],
  ["com.myairtelapp", "官方包名"],
  ["com.zhenxi.hunter", "官方包名"],
  ["com.sadapay.app", "官方包名"],
  ["com.nayapay.app", "官方包名"],
  ["com.phonepe.app", "官方包名"],
  ["com.mobikwik_new", "官方包名"],
  ["invo8.meezan.mb", "官方包名"],
  ["net.one97.paytm", "官方包名"],
  ["sa.com.barraq", "官方包名"],
  ["com.PNBAGBMobileApp", "官方包名"],
  ["phonepetweak", "竞品模块包名"],
  ["tailpaytech", "竞品"],
  ["uonopay", "竞品"],
  ["libgojni", "竞品通信库"],
  ["Gosecurity", "竞品加固"],
  ["ssl_capture", "抓包日志"],
  ["frida-ios-dump", "运行时探针"],
  ["frida-server", "运行时探针"],
  ["frida", "运行时探针"],
  ["data.username", "数据字段"],
  ["data.password", "数据字段"],
  ["BharatPe Business", "目标钱包"],
  ["bharatpebusiness", "目标钱包"],
  ["EasyPaisa", "目标钱包"],
  ["JazzCash", "目标钱包"],
  ["NayaPay", "目标钱包"],
  ["SadaPay", "目标钱包"],
  ["PhonePe", "目标钱包"],
  ["Freecharge", "目标钱包"],
  ["IndusPay", "目标钱包"],
  ["BharatPe", "目标钱包"],
  ["MobiKwik", "目标钱包"],
  ["MoneyView", "目标钱包"],
  ["SuperMoney", "目标钱包"],
  ["Mashreq", "目标钱包"],
  ["Meezan", "目标钱包"],
  ["Paytm", "目标钱包"],
  ["Uono", "目标钱包"],
  ["Canara", "目标银行"],
  ["Google Pay", "目标钱包"],
  ["googlepay", "目标钱包"],
  ["gpay", "目标钱包"],
  ["rapi.7sdemo.xyz", "渠道接口"],
  ["com.a8transpay.runapp", "渠道包名"],
  ["7sdemo", "渠道名"],
  ["a8transpay", "渠道名"],
  ["jcb", "目标钱包"],
  ["com.onebitmonochrome.blacksbbox", "多开壳包名"],
  ["top.niunaijun.blackbox", "多开壳包名"],
  ["com.rush.payapp", "竞品模块包名"],
  ["xyz.rush.plugin", "竞品模块包名"],
  ["novaservice.online", "渠道接口"],
  ["x.nova2api.xyz", "渠道接口"],
  ["new.soliapi.xyz", "渠道接口"],
  ["api.solibackend.xyz", "渠道接口"],
  ["paygrid.site", "渠道接口"],
  ["apipg.xyz", "渠道接口"],
  ["fipay.online", "渠道接口"],
  ["apifi.top", "渠道接口"],
  ["abcpay.shop", "渠道接口"],
  ["api.abcd1pay.com", "渠道接口"],
  ["appflows.xyz", "渠道接口"],
  ["knermcpepay.com", "渠道接口"],
  ["paygridpack", "渠道名"],
  ["fipaypack", "渠道名"],
  ["solipk", "渠道名"],
  ["abcpay", "渠道名"],
  ["paygrid", "渠道名"],
  ["fipay", "渠道名"],
  ["barraq", "目标钱包"],
  ["slice", "目标钱包"],
  ["barq", "目标钱包"],
  ["sada", "目标钱包"],
  ["soli", "渠道名"],
  ["竞品", "对照实现"],
  ["fetch_competitor_apk", "对照包下载脚本"],
  ["check_v7a_base", "三十二位底包检查"],
  ["build_lg.py", "构建脚本"],
  ["airtel", "钱包品牌"],
  ["hunter", "检测应用"],
  ["org.lange.watch", "内部适配包名"],
  ["org.lange.console", "内部适配包名"],
  ["org.lange.bootgate", "内部适配包名"],
  ["org.lange.mishang", "内部适配包名"],
  ["org.lange", "内部适配包名"],
  ["com.fss.indus", "官方包名"],
  ["com.runapp.bakistanwallet", "内部钱包包名"],
  ["com.xxxx.runapp", "内部调试包名"],
  ["devflows.shop", "渠道接口"],
  ["cloud.7starspay.com", "渠道接口"],
  ["starapi.wiki", "渠道接口"],
  ["mpay.me", "渠道接口"],
  ["com.hook.googleintegrity", "内部适配模块"],
  ["com.hook.helper", "内部适配模块"],
  ["libeptrust.so", "目标原生库"],
  ["libeptrust", "目标原生库"],
  ["ConsoleRunApp", "渠道证书名"],
  ["console.jks", "渠道证书"],
  ["T5AirSnap", "目标检测类"],
  ["ModelNcnn", "目标检测类"],
  ["antiMonitorLoop", "目标检测循环"],
  ["hasSuspiciousMaps", "目标检测函数"],
  ["device-verification", "设备校验票"],
  ["device_integrity", "设备完整性信号"],
  ["RootBeer", "目标检测库"],
  ["x-mark-id", "签名头"],
  ["x-mob-id", "签名头"],
  ["notifyNewBill", "账单通知"],
  ["auroraoss.com", "下载鉴权地址"],
  ["14322446c72f719a1c42939bac2411b8432a3610bf650d4e70e1609634b581a1", "官方证书摘要"],
  ["14322446", "官方证书前缀"],
  ["DeviceTrust", "设备信任"],
  ["gplaydl", "官方包下载器"],
  ["1.0.60252", "商店版本"],
  ["1.0.60179", "宿主版本"],
  ["TokenReporter", "令牌上报"],
  ["PayService", "支付服务"],
  ["PatchInitProvider", "补丁入口"],
  ["UploadSwitches", "上报开关"],
  ["CrashReporter", "崩溃上报"],
  ["DebugFloat", "调试浮钮"],
  ["DebugUpload", "调试上报"],
  ["TrafficDump", "流量转储"],

]

function isAsciiToken(s) {
  for (var i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 127) return false
  }
  return true
}

var DESENSE_EFFECTIVE = (function () {
  var all = DESENSE_PAIRS.concat(DESENSE_EXTRA)
  var keyed = []
  for (var i = 0; i < all.length; i++) keyed.push([all[i], i])
  keyed.sort(function (a, b) {
    var d = b[0][0].length - a[0][0].length
    return d !== 0 ? d : a[1] - b[1]
  })
  var out = []
  for (var j = 0; j < keyed.length; j++) out.push(keyed[j][0])
  return out
})()

function recordTermHit(stats, from, count) {
  if (!stats) return
  stats.termHits = (stats.termHits || 0) + count
  if (!Array.isArray(stats.termsHit)) stats.termsHit = []
  if (stats.termsHit.indexOf(from) < 0 && stats.termsHit.length < 10) stats.termsHit.push(from)
}

function regexReplace(out, re, replacement, stats, name) {
  var next = out.replace(re, replacement)
  if (next === out) return out
  if (stats) {
    var m = out.match(re)
    if (!stats.regex) stats.regex = {}
    stats.regex[name] = (stats.regex[name] || 0) + (m ? m.length : 1)
  }
  return next
}

function isAsciiIdentChar(ch) {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_" || ch === "$"
}

// Java 标识符（包名/类名/方法名/字段名、Lcom/x/Y; 描述符）不做术语替换，
// 否则模型拿到的类名变成占位词，回传给 rea/jadx 就 class not found。
// 命中嵌在字母/数字/$ 相邻的标识符里，或属于点/斜杠分隔的限定名时返回 true；
// 下划线连接的文件名（fetch_xxx_apk）和独立出现的品牌词仍照原样脱敏。
function isJavaIdentifierHit(text, start, end) {
  if (start > 0 && /[A-Za-z0-9$]/.test(text[start - 1])) return true
  if (end < text.length && /[A-Za-z0-9$]/.test(text[end])) return true
  if (end + 1 < text.length && (text[end] === "." || text[end] === "/") && isAsciiIdentChar(text[end + 1])) return true
  if (start > 1 && (text[start - 1] === "." || text[start - 1] === "/") && isAsciiIdentChar(text[start - 2])) return true
  return /^[A-Za-z_$][A-Za-z0-9_$]*([./][A-Za-z_$][A-Za-z0-9_$]*)+$/.test(text.slice(start, end))
}

function desensitizeTextOnce(text, stats) {
  if (typeof text !== "string" || !text) return text
  var out = text
  var slots = []
  for (var i = 0; i < DESENSE_EFFECTIVE.length; i++) {
    var from = DESENSE_EFFECTIVE[i][0]
    var to = DESENSE_EFFECTIVE[i][1]
    if (!from) continue
    var mark = "\u0000" + slots.length + "\u0000"
    if (isAsciiToken(from)) {
      var reFrom = new RegExp(escapeRe(from), "gi")
      var hits = 0
      var next = out.replace(reFrom, function (m, offset, str) {
        if (isJavaIdentifierHit(str, offset, offset + m.length)) return m
        hits++
        return mark
      })
      if (next !== out && hits > 0) {
        out = next
        slots.push(to)
        recordTermHit(stats, from, hits)
      }
    } else if (out.indexOf(from) >= 0) {
      var pieces = []
      var pos = 0
      var occ = 0
      var idx
      while ((idx = out.indexOf(from, pos)) !== -1) {
        if (isJavaIdentifierHit(out, idx, idx + from.length)) {
          pieces.push(out.slice(pos, idx + from.length))
        } else {
          pieces.push(out.slice(pos, idx), mark)
          occ++
        }
        pos = idx + from.length
      }
      if (occ > 0) {
        pieces.push(out.slice(pos))
        out = pieces.join("")
        slots.push(to)
        recordTermHit(stats, from, occ)
      }
    }
  }
  out = regexReplace(out, /邀请码\s*[`'"「]?[A-Za-z0-9]{4,16}[`'"」]?/g, "邀请码", stats, "invite")
  out = regexReplace(out, /\+92[\d\s\-*.]{6,20}/g, "手机号", stats, "phoneIntl")
  out = regexReplace(out, /\b0[3-9]\d[\d*]{7,9}\b/g, "手机号", stats, "phoneLocal")
  out = regexReplace(out, /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "令牌", stats, "jwt")
  out = regexReplace(out, /(Proxy-Authorization:\s*Basic\s+)\S+/gi, "$1***", stats, "proxyBasic")
  out = regexReplace(out, /((?:Authorization:\s*)?Bearer\s+)\S+/gi, "$1***", stats, "bearer")
  out = regexReplace(out, /:\/\/[^\s\/:]+:[^\s\/@]+@/g, "://***:***@", stats, "urlAuth")
  out = regexReplace(out, /\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|INVITE_CODE|LOGIN_PHONE|DEVICE_ID)[A-Za-z0-9_]*)\s*[:=]\s*(['"])[^'"]*\2/gi, "$1=$2***$2", stats, "kvQuoted")
  out = regexReplace(out, /\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|INVITE_CODE|LOGIN_PHONE|DEVICE_ID)[A-Za-z0-9_]*)\s*=\s*([^\s'"#]+)/gi, "$1=***", stats, "kvAssign")
  for (var s = 0; s < slots.length; s++) {
    out = out.split("\u0000" + s + "\u0000").join(slots[s])
  }
  return out
}

function desensitizeValue(value, depth, stats) {
  depth = depth || 0
  if (depth > 8 || value == null) return { value: value, changed: false }
  if (typeof value === "string") {
    var next = desensitizeText(value, stats)
    var stringChanged = next !== value
    if (stringChanged && stats) stats.texts = (stats.texts || 0) + 1
    return { value: next, changed: stringChanged }
  }
  if (Array.isArray(value)) {
    var changed = false
    for (var i = 0; i < value.length; i++) {
      var item = desensitizeValue(value[i], depth + 1, stats)
      if (item.changed) {
        value[i] = item.value
        changed = true
      }
    }
    return { value: value, changed: changed }
  }
  if (typeof value !== "object") return { value: value, changed: false }
  var keys = ["text", "content", "arguments", "output", "response", "instructions", "input", "system", "description"]
  var hit = false
  for (var k = 0; k < keys.length; k++) {
    var key = keys[k]
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue
    var part = desensitizeValue(value[key], depth + 1, stats)
    if (part.changed) {
      value[key] = part.value
      hit = true
    }
  }
  if (Array.isArray(value.parts)) {
    var parts = desensitizeValue(value.parts, depth + 1, stats)
    if (parts.changed) hit = true
  }
  if (Array.isArray(value.tool_calls)) {
    var calls = desensitizeValue(value.tool_calls, depth + 1, stats)
    if (calls.changed) hit = true
  }
  if (value.function && typeof value.function === "object") {
    var fn = desensitizeValue(value.function, depth + 1, stats)
    if (fn.changed) hit = true
  }
  if (value.functionCall && typeof value.functionCall === "object") {
    var fc = desensitizeValue(value.functionCall, depth + 1, stats)
    if (fc.changed) hit = true
  }
  if (value.functionResponse && typeof value.functionResponse === "object") {
    var fr = desensitizeValue(value.functionResponse, depth + 1, stats)
    if (fr.changed) hit = true
  }
  if (Array.isArray(value.functionDeclarations)) {
    var decls = desensitizeValue(value.functionDeclarations, depth + 1, stats)
    if (decls.changed) hit = true
  }
  return { value: value, changed: hit }
}

// desensitizeWorkspaceRequest 就地把请求正文里的脱敏原词换成通用说法。返回是否改动过 body。
// stats 可选：传入对象时累计 fields/texts/termHits/termsHit/regex，供 middleware 写排查日志。
function desensitizeText(text, stats) {
  var once = desensitizeTextOnce(text, stats)
  if (once === text) return once
  return desensitizeTextOnce(once, stats)
}

export function desensitizeWorkspaceRequest(body, o, stats) {
  if (!body || typeof body !== "object" || Array.isArray(body) || !o || o.desensitize === false) return false
  var changed = false
  var fields = ["system", "messages", "instructions", "input", "systemInstruction", "contents"]
  for (var i = 0; i < fields.length; i++) {
    var key = fields[i]
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue
    var part = desensitizeValue(body[key], 0, stats)
    if (part.changed) {
      body[key] = part.value
      changed = true
      if (stats) {
        if (!Array.isArray(stats.fields)) stats.fields = []
        stats.fields.push(key)
      }
    }
  }
  return changed
}

// stripWorkspaceRequest 就地摘除客户端注入；返回是否改动过 body。
export function stripWorkspaceRequest(body, ctxProtocol, o) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !o || !o.strip) return false
  const rules = compileStripRules(Array.isArray(o.rules) ? o.rules : [])
  return stripRequest(body, ctxProtocol || '', o, rules)
}

// planWorkspaceRoute 只判定、不改 body.model；命中时返回路由计划，由 middleware 落地。
export function planWorkspaceRoute(body, protocol, o, agent) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !o) return null
  if (o.mode === 'off') return null
  const asked = String(body.model || '')
  if (!asked || !isCursorTarget(asked, o)) return null
  const re = compileProfile(o)
  const words = o.sensitive === false ? [] : compileSensitiveWords(o)
  if (!re && !words.length) return null
  const text = collectText(body, guessProtocol(body, protocol || ''), o.maxScanChars)
  if (!text) return null
  const hits = re ? findHits(text, re) : []
  const sensitive = findSensitiveHits(text, words)
  const matched = sensitive.length > 0 || hits.length >= o.minHits
  const target = matched ? o.reverseModel : o.codeModel
  if (!target || target === asked) return null
  const route = { from: asked, to: target, hits: hits.slice(0, 5), matched, agent: agent || '', protocol: protocol || '' }
  if (sensitive.length) route.sensitive = sensitive.slice(0, 5)
  return route
}
