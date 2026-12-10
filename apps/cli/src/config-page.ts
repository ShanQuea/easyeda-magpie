export const CONFIG_PAGE = String.raw`<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>灵鹊 · 设置</title>
<style>
:root {
	--bg: #f7f8fa; --surface: #ffffff; --surface-2: #f2f4f7; --surface-hover: #f5f7fa;
	--border: #e4e7ec; --border-strong: #d0d5dd;
	--text: #101828; --text-2: #475467; --text-3: #8a94a6;
	--accent: #2563eb; --accent-hover: #1d4ed8; --accent-soft: #eef3fe; --accent-fg: #ffffff;
	--ok: #12b76a; --ok-soft: #ecfdf3; --ok-text: #027a48;
	--warn: #f79009; --warn-soft: #fffaeb; --warn-text: #b54708;
	--err: #f04438; --err-soft: #fef3f2; --err-text: #b42318;
	--shadow-sm: 0 1px 2px rgba(16, 24, 40, .05);
	--shadow-md: 0 4px 12px rgba(16, 24, 40, .08), 0 1px 3px rgba(16, 24, 40, .06);
	--focus: 0 0 0 3px rgba(37, 99, 235, .22);
	--mono: ui-monospace, "SFMono-Regular", "Cascadia Mono", Consolas, monospace;
	color-scheme: light;
}
@media (prefers-color-scheme: dark) {
	:root:not([data-theme="light"]) {
		--bg: #0b0d12; --surface: #13161c; --surface-2: #1a1e26; --surface-hover: #1c2029;
		--border: #252a33; --border-strong: #343b47;
		--text: #e6e9ef; --text-2: #a3acb9; --text-3: #6b7482;
		--accent: #3b82f6; --accent-hover: #60a5fa; --accent-soft: rgba(59, 130, 246, .14); --accent-fg: #ffffff;
		--ok: #32d583; --ok-soft: rgba(50, 213, 131, .12); --ok-text: #32d583;
		--warn: #fdb022; --warn-soft: rgba(253, 176, 34, .12); --warn-text: #fdb022;
		--err: #f97066; --err-soft: rgba(249, 112, 102, .12); --err-text: #f97066;
		--shadow-sm: 0 1px 2px rgba(0, 0, 0, .3);
		--shadow-md: 0 8px 24px rgba(0, 0, 0, .45);
		--focus: 0 0 0 3px rgba(59, 130, 246, .35);
		color-scheme: dark;
	}
}
:root[data-theme="dark"] {
	--bg: #0b0d12; --surface: #13161c; --surface-2: #1a1e26; --surface-hover: #1c2029;
	--border: #252a33; --border-strong: #343b47;
	--text: #e6e9ef; --text-2: #a3acb9; --text-3: #6b7482;
	--accent: #3b82f6; --accent-hover: #60a5fa; --accent-soft: rgba(59, 130, 246, .14); --accent-fg: #ffffff;
	--ok: #32d583; --ok-soft: rgba(50, 213, 131, .12); --ok-text: #32d583;
	--warn: #fdb022; --warn-soft: rgba(253, 176, 34, .12); --warn-text: #fdb022;
	--err: #f97066; --err-soft: rgba(249, 112, 102, .12); --err-text: #f97066;
	--shadow-sm: 0 1px 2px rgba(0, 0, 0, .3);
	--shadow-md: 0 8px 24px rgba(0, 0, 0, .45);
	--focus: 0 0 0 3px rgba(59, 130, 246, .35);
	color-scheme: dark;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; scroll-padding-top: 24px; }
body {
	margin: 0; background: var(--bg); color: var(--text);
	font: 14px/1.57 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif;
	-webkit-font-smoothing: antialiased;
}
svg.i { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
code, .mono { font-family: var(--mono); font-size: 12px; }

/* 布局：左侧导航 + 内容列 */
.app { display: grid; grid-template-columns: 224px minmax(0, 1fr); min-height: 100vh; }
.nav { position: sticky; top: 0; height: 100vh; padding: 24px 16px; border-right: 1px solid var(--border); background: var(--surface); display: flex; flex-direction: column; gap: 4px; }
.brand { display: flex; align-items: center; gap: 8px; padding: 0 8px 24px; }
.brand-mark { width: 32px; height: 32px; border-radius: 8px; background: var(--accent); color: var(--accent-fg); display: grid; place-items: center; }
.brand-mark svg.i { width: 18px; height: 18px; }
.brand-name { font-size: 16px; font-weight: 600; line-height: 1.2; }
.brand-sub { font-size: 12px; color: var(--text-3); }
.nav a { display: flex; align-items: center; gap: 8px; padding: 8px; border-radius: 8px; color: var(--text-2); text-decoration: none; font-weight: 500; }
.nav a:hover { background: var(--surface-hover); color: var(--text); }
.nav a.active { background: var(--accent-soft); color: var(--accent); }
.nav a:focus-visible { outline: none; box-shadow: var(--focus); }
.nav-foot { margin-top: auto; display: flex; flex-direction: column; gap: 8px; }
.content { padding: 40px 32px 128px; }
.column { max-width: 880px; margin: 0 auto; }
.page-title { font-size: 24px; font-weight: 600; line-height: 1.33; margin: 0 0 8px; }
.page-sub { color: var(--text-2); margin: 0 0 40px; }
section.block { margin-bottom: 48px; }
.block-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; margin-bottom: 16px; flex-wrap: wrap; }
.block-head h2 { font-size: 16px; font-weight: 600; margin: 0 0 4px; }
.block-head p { margin: 0; color: var(--text-2); font-size: 12px; max-width: 560px; }

/* 卡片 */
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; box-shadow: var(--shadow-sm); }
.card + .card { margin-top: 16px; }
.card-head { display: flex; align-items: center; gap: 8px; padding: 16px; min-height: 56px; }
.card-body { padding: 0 16px 16px; }
.card-body.split { border-top: 1px solid var(--border); padding-top: 16px; }
.card-title { font-weight: 600; }
.muted { color: var(--text-3); }
.sub { color: var(--text-2); font-size: 12px; }
.spacer { flex: 1; }
.empty { padding: 24px 16px; text-align: center; color: var(--text-3); font-size: 12px; }

/* 按钮 */
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; height: 32px; padding: 0 12px; border-radius: 8px; border: 1px solid var(--border-strong); background: var(--surface); color: var(--text); font: inherit; font-weight: 500; cursor: pointer; white-space: nowrap; transition: background .12s, border-color .12s, color .12s; }
.btn:hover:not(:disabled) { background: var(--surface-hover); border-color: var(--text-3); }
.btn:focus-visible { outline: none; box-shadow: var(--focus); border-color: var(--accent); }
.btn:disabled { opacity: .5; cursor: not-allowed; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
.btn.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
.btn.ghost { border-color: transparent; background: transparent; color: var(--text-2); }
.btn.ghost:hover:not(:disabled) { background: var(--surface-2); color: var(--text); border-color: transparent; }
.btn.danger { color: var(--err-text); }
.btn.danger.armed { background: var(--err); border-color: var(--err); color: #fff; }
.btn.icon { width: 32px; padding: 0; }
.btn.sm { height: 28px; padding: 0 8px; font-size: 12px; }
.spinner { width: 14px; height: 14px; border-radius: 50%; border: 2px solid currentColor; border-right-color: transparent; animation: spin .7s linear infinite; flex: none; }
@keyframes spin { to { transform: rotate(360deg); } }

/* 表单 */
.fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.field > span.label { font-size: 12px; font-weight: 500; color: var(--text-2); }
.input, .select { height: 32px; width: 100%; min-width: 0; padding: 0 8px; border-radius: 8px; border: 1px solid var(--border-strong); background: var(--surface); color: var(--text); font: inherit; transition: border-color .12s, box-shadow .12s; }
.select { padding-right: 24px; appearance: none; background-image: linear-gradient(45deg, transparent 50%, var(--text-3) 50%), linear-gradient(135deg, var(--text-3) 50%, transparent 50%); background-position: calc(100% - 13px) 14px, calc(100% - 9px) 14px; background-size: 4px 4px; background-repeat: no-repeat; }
.input::placeholder { color: var(--text-3); }
.input:hover, .select:hover { border-color: var(--text-3); }
.input:focus, .select:focus { outline: none; border-color: var(--accent); box-shadow: var(--focus); }
.input:disabled, .select:disabled { background: var(--surface-2); color: var(--text-3); cursor: not-allowed; }
.input.invalid { border-color: var(--err); }
.input.invalid:focus { box-shadow: 0 0 0 3px var(--err-soft); }
.input.mono { font-family: var(--mono); font-size: 12px; }
.msg { font-size: 12px; min-height: 0; }
.msg.err { color: var(--err-text); }
.msg.warn { color: var(--warn-text); }
.msg.hint { color: var(--text-3); }
.with-btn { position: relative; display: flex; }
.with-btn .input { padding-right: 36px; }
.with-btn .btn { position: absolute; right: 0; top: 0; border-color: transparent; background: transparent; color: var(--text-3); }
.with-btn .btn:hover:not(:disabled) { color: var(--text); background: transparent; border-color: transparent; }
.search { position: relative; flex: 1 1 200px; min-width: 0; }
.search svg.i { position: absolute; left: 8px; top: 8px; color: var(--text-3); }
.search .input { padding-left: 32px; }

/* 开关、单选、复选 */
.switch { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; user-select: none; font-size: 14px; }
.switch input { position: absolute; opacity: 0; width: 1px; height: 1px; }
.switch .track { width: 32px; height: 18px; border-radius: 9px; background: var(--border-strong); position: relative; transition: background .15s; flex: none; }
.switch .track::after { content: ""; position: absolute; left: 2px; top: 2px; width: 14px; height: 14px; border-radius: 50%; background: #fff; box-shadow: var(--shadow-sm); transition: transform .15s; }
.switch input:checked + .track { background: var(--accent); }
.switch input:checked + .track::after { transform: translateX(14px); }
.switch input:focus-visible + .track { box-shadow: var(--focus); }
.switch input:disabled + .track { opacity: .5; }
input[type="checkbox"].check, input[type="radio"].check { width: 16px; height: 16px; margin: 0; accent-color: var(--accent); flex: none; cursor: pointer; }

/* 分段控件 */
.seg { display: inline-flex; padding: 2px; gap: 2px; border-radius: 8px; background: var(--surface-2); border: 1px solid var(--border); max-width: 100%; overflow-x: auto; }
.seg button { height: 26px; padding: 0 8px; border: 0; border-radius: 6px; background: transparent; color: var(--text-2); font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap; }
.seg button:hover:not(:disabled) { color: var(--text); }
.seg button[aria-pressed="true"] { background: var(--surface); color: var(--text); box-shadow: var(--shadow-sm), 0 0 0 1px var(--border-strong); }
.seg button:focus-visible { outline: none; box-shadow: var(--focus); }
.seg button:disabled { cursor: not-allowed; opacity: .5; }

/* 标签、圆点 */
.badge { display: inline-flex; align-items: center; height: 20px; padding: 0 8px; border-radius: 10px; background: var(--surface-2); border: 1px solid var(--border); color: var(--text-2); font-size: 12px; font-weight: 500; white-space: nowrap; }
.badge.accent { background: var(--accent-soft); border-color: transparent; color: var(--accent); }
.badge.warn { background: var(--warn-soft); border-color: transparent; color: var(--warn-text); }
.badge.ok { background: var(--ok-soft); border-color: transparent; color: var(--ok-text); }
.badge.err { background: var(--err-soft); border-color: transparent; color: var(--err-text); }
.status { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text-2); min-width: 0; overflow-wrap: anywhere; }
.card-head .main { min-width: 0; flex: 1 1 auto; }
.channel .card-head .status { white-space: nowrap; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--text-3); flex: none; }
.dot.ok { background: var(--ok); box-shadow: 0 0 0 3px var(--ok-soft); }
.dot.err { background: var(--err); box-shadow: 0 0 0 3px var(--err-soft); }
.dot.warn { background: var(--warn); box-shadow: 0 0 0 3px var(--warn-soft); }
.chip { display: inline-flex; align-items: center; gap: 8px; max-width: 100%; height: 24px; padding: 0 8px; border-radius: 8px; background: var(--accent-soft); color: var(--accent); font-size: 12px; font-weight: 500; overflow: hidden; }
.chip span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip.none { background: var(--surface-2); color: var(--text-3); }
.chip.warn { background: var(--warn-soft); color: var(--warn-text); height: auto; min-height: 24px; padding: 4px 8px; white-space: normal; }

/* 渠道卡 */
.channel .card-head { cursor: pointer; user-select: none; }
.channel .card-head:hover { background: var(--surface-hover); border-radius: 8px; }
.channel.open .card-head:hover { border-radius: 8px 8px 0 0; }
.channel .chev { color: var(--text-3); transition: transform .15s; }
.channel.open .chev { transform: rotate(90deg); }
.channel .name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 16px 0 8px; }
.models { border: 1px solid var(--border); border-radius: 8px; max-height: 264px; overflow: auto; }
.model-row { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--border); cursor: pointer; min-width: 0; }
.model-row:last-child { border-bottom: 0; }
.model-row:hover { background: var(--surface-hover); }
.model-row .id { font-family: var(--mono); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.model-row .nm { color: var(--text-3); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.row + .row { margin-top: 8px; }
.test-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--border); }
.test-line .select { width: auto; max-width: 280px; }
.result { font-size: 12px; overflow-wrap: anywhere; }
.result.ok { color: var(--ok-text); }
.result.err { color: var(--err-text); }

/* 预设菜单 */
.menu-wrap { position: relative; }
.menu { position: absolute; right: 0; top: 40px; z-index: 20; width: 320px; max-width: calc(100vw - 32px); padding: 8px; border-radius: 8px; background: var(--surface); border: 1px solid var(--border); box-shadow: var(--shadow-md); display: grid; grid-template-columns: 1fr 1fr; gap: 4px; }
.menu[hidden] { display: none; }
.menu button { display: flex; flex-direction: column; align-items: flex-start; gap: 0; padding: 8px; border: 0; border-radius: 6px; background: transparent; color: var(--text); font: inherit; text-align: left; cursor: pointer; }
.menu button:hover, .menu button:focus-visible { background: var(--surface-2); outline: none; }
.menu button small { color: var(--text-3); font-size: 12px; }

/* 角色卡 */
.roles { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.roles .card + .card { margin-top: 0; }
.role { display: flex; flex-direction: column; padding: 16px; gap: 16px; }
.role.unset { background: linear-gradient(var(--surface), var(--surface)); }
.role-top { display: flex; gap: 12px; align-items: flex-start; }
.role-icon { width: 40px; height: 40px; border-radius: 8px; display: grid; place-items: center; background: var(--accent-soft); color: var(--accent); flex: none; }
.role.unset .role-icon { background: var(--surface-2); color: var(--text-3); }
.role-icon svg.i { width: 20px; height: 20px; }
.role-title { display: flex; align-items: center; gap: 8px; font-weight: 600; }
.role-duty { color: var(--text-2); font-size: 12px; margin-top: 4px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.role .pickers { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 8px; }
.role .foot { display: flex; flex-direction: column; gap: 8px; margin-top: auto; }
.role .label { font-size: 12px; font-weight: 500; color: var(--text-2); }

/* 运行环境 */
.list { border-top: 1px solid var(--border); }
.item { display: flex; align-items: center; gap: 12px; padding: 12px 16px; border-bottom: 1px solid var(--border); min-width: 0; }
.item:last-child { border-bottom: 0; border-radius: 0 0 8px 8px; }
label.item { cursor: pointer; }
label.item:hover { background: var(--surface-hover); }
.item .main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.item .path { font-family: var(--mono); font-size: 12px; color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.item .title { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.manual { display: flex; gap: 8px; padding: 16px; border-top: 1px solid var(--border); flex-wrap: wrap; }
.manual .with-btn, .manual > .input { flex: 1 1 240px; }

/* 关于 */
dl.kv { display: grid; grid-template-columns: 120px minmax(0, 1fr); gap: 8px 16px; margin: 0; padding: 16px; }
dl.kv dt { color: var(--text-2); font-size: 12px; padding-top: 2px; }
dl.kv dd { margin: 0; overflow-wrap: anywhere; }
table.cmds { width: 100%; border-collapse: collapse; }
table.cmds td { padding: 8px 16px; border-top: 1px solid var(--border); vertical-align: top; }
table.cmds td:first-child { white-space: nowrap; width: 1%; }
table.cmds code { background: var(--surface-2); border: 1px solid var(--border); border-radius: 6px; padding: 2px 6px; }

/* 保存条、提示 */
.savebar { position: fixed; left: 224px; right: 0; bottom: 24px; display: flex; justify-content: center; pointer-events: none; padding: 0 16px; z-index: 30; }
.savebar .inner { pointer-events: auto; width: 100%; max-width: 880px; display: flex; align-items: center; gap: 8px; padding: 8px 8px 8px 16px; border-radius: 8px; background: var(--surface); border: 1px solid var(--border); box-shadow: var(--shadow-md); transform: translateY(16px); opacity: 0; transition: transform .18s, opacity .18s; visibility: hidden; }
.savebar.show .inner { transform: none; opacity: 1; visibility: visible; }
.savebar .text { flex: 1; display: flex; align-items: center; gap: 8px; font-weight: 500; min-width: 0; }
.toast { position: fixed; right: 24px; top: 24px; z-index: 40; display: flex; align-items: center; gap: 8px; max-width: min(420px, calc(100vw - 32px)); padding: 12px 16px; border-radius: 8px; background: var(--surface); border: 1px solid var(--border); box-shadow: var(--shadow-md); transform: translateY(-8px); opacity: 0; transition: transform .18s, opacity .18s; pointer-events: none; }
.toast.show { transform: none; opacity: 1; }
.toast.ok svg.i { color: var(--ok); }
.toast.err svg.i { color: var(--err); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }

@media (max-width: 720px) {
	.app { grid-template-columns: minmax(0, 1fr); }
	table.cmds td:first-child { white-space: normal; width: 45%; }
	table.cmds code { word-break: break-all; }
	.scan-meta { display: none; }
	.nav { position: sticky; top: 0; z-index: 25; height: auto; flex-direction: row; align-items: center; padding: 8px 16px; border-right: 0; border-bottom: 1px solid var(--border); overflow-x: auto; gap: 4px; }
	.brand { padding: 0 8px 0 0; }
	.brand-text { display: none; }
	.nav a { flex: none; padding: 6px 8px; }
	.nav a svg.i { display: none; }
	.nav { scrollbar-width: none; }
	.nav::-webkit-scrollbar { display: none; }
	.nav-foot { margin: 0 0 0 auto; flex-direction: row; }
	.nav-foot .theme-label { display: none; }
	.content { padding: 24px 16px 128px; }
	.fields, .roles, .role .pickers { grid-template-columns: 1fr; }
	.savebar { left: 0; bottom: 16px; }
	dl.kv { grid-template-columns: 1fr; gap: 2px; }
	dl.kv dd { margin-bottom: 8px; }
	.toast { right: 16px; top: 64px; }
}
</style>
</head>
<body>
<div class="app">
	<nav class="nav" id="nav"></nav>
	<main class="content"><div class="column" id="main"></div></main>
</div>
<div class="savebar" id="savebar"><div class="inner" role="region" aria-live="polite"></div></div>
<div class="toast" id="toast" role="status" aria-live="polite"></div>
<script>
(function () {
	'use strict';
	var token = new URLSearchParams(location.search).get('t') || '';

	// ---------- 文案 ----------
	var TEXT = {
		zh: {
			title: '灵鹊 · 设置', brandSub: '嘉立创EDA 设计助手', pageTitle: '设置', pageSub: '模型渠道、团队角色和运行环境。保存后，正在运行的 magpie agent 从下一个任务起生效。',
			navChannels: '渠道', navRoles: '角色卡', navEnv: '运行环境', navMemory: '记忆与规范', navParts: '我的料', navAbout: '关于',
			partsTitle: '我的料', partsDesc: '手上有的、想优先用的器件，和你的选型偏好。每次对话都带给 AI：选型时优先用这些，过库存关时也不会再问你（默认你自己备料）。',
			partsSearchHint: '输入型号或立创编号，如 TP4056、AO3400A、C8734', partsSearch: '搜嘉立创', partsSearching: '正在查…', partsAdd: '加入', partsAdded: '已在我的料',
			partsNoResult: '没搜到，换个型号写法试试', partsSourceStock: '数据来自 {0}，库存是嘉立创贴片仓库的', partsSourceRef: '数据来自 {0}，库存不是贴片仓库的，仅供参考',
			partsMine: '我登记的料', partsEmpty: '还没有登记的料。上面搜型号，点「加入」。', partsQty: '数量', partsNote: '备注，如：有一卷、优先用', partsRemove: '移除',
			partsStockN: '贴片库存 {0}', partsStockOut: '贴片缺货',
			partsNotes: '选型偏好', partsNotesHint: '例如：阻容优先 0603 基础库；LDO 优先 AMS1117；不用 BGA；LED 用 0805',
			clsBasic: '基础库', clsPreferred: '优选库', clsExtended: '扩展库',
			memTitle: '记忆与规范', memDesc: '每次对话都会带给 AI。团队规范对所有工程生效；工程记忆只对选中的工程生效。AI 用 remember 记下的也写在这里。',
			memTeam: '团队规范', memTeamHint: '例如：去耦电容紧贴电源脚、过孔不打在焊盘上、丝印字高不小于 0.8mm', memProject: '工程记忆', memProjectHint: '这个工程的偏好和已经定下的决定',
			memShared: '工程共享规范', memSharedHint: '工程目录里的 .magpie/memory.md，随工程提交给大家用；和个人笔记冲突时以它为准（这里只读）', memNoProject: '还没有记过东西的工程；打开过的工程会出现在这里',
			memOver: '超过 {0} 字上限', memCurrent: '（当前）', ckptLabel: '改图前自动打检查点', ckptHint: 'AI 每轮第一次改图前先替你存盘，再把工程文件拷一份；/undo 回退，/diff 看改了什么',
			themeSystem: '跟随系统', themeLight: '浅色', themeDark: '深色',
			chTitle: '渠道', chDesc: '每个渠道是一家模型服务或中转。填好 API Key，拉取模型后勾选要用的。Key 只存在本机配置文件里，页面上只显示头尾。',
			addChannel: '添加渠道', custom: '自定义', customSub: '任意 OpenAI 兼容接口', noChannels: '还没有渠道。点「添加渠道」从常用服务商开始。',
			name: '名称', kind: '接口类型', baseUrl: '接口地址', apiKey: 'API Key', keySaved: '已保存 {0}，留空不改', keyNew: '粘贴 API Key',
			showKey: '显示', hideKey: '隐藏', nameRequired: '名称不能为空', urlInvalid: '地址要以 http:// 或 https:// 开头', keyMissing: '还没填 API Key',
			defaultUrl: '留空使用官方地址', cacheKey: '请求带缓存键', cacheKeyHint: 'prompt_cache_key，OpenAI 和多数中转认',
			models: '模型', fetch: '拉取模型', fetching: '拉取中', fetched: '拉到 {0} 个模型', filter: '搜索模型', onlyEnabled: '只看已选', countOf: '已选 {0} / 共 {1}',
			noModels: '还没有模型，拉取或手动添加', noMatch: '没有匹配的模型', addModel: '手动添加模型 id', add: '添加',
			test: '测试', testing: '测试中', testHint: '发一句「Reply with OK」看能不能通', okIn: '可用 · {0} ms', failIn: '失败 · {0} ms：',
			stUntested: '未测试', stOk: '可用', stFail: '失败', remove: '删除', confirmRemove: '确认删除', modelsCount: '{0} 个模型',
			roTitle: '角色卡', roDesc: '主设计师必配。其余角色不配就按卡片上写的方式退回；审查员最好和主设计师用不同厂商。',
			channel: '渠道', model: '模型', unassigned: '未配置', pickChannel: '选择渠道', noEnabled: '先在渠道里勾选模型', effort: '推理强度',
			effortAnthropic: 'Anthropic 接口暂不支持调节推理强度', vision: '能看图', visionHint: '关掉后，布局图交给看图员转成文字', sameVendor: '和主设计师是同一家厂商，盲点容易重合',
			designerMissing: '还没有选主设计师，magpie agent 会退回环境变量', fallback: '不配时：', clear: '清除', notListed: '（未勾选）',
			effNone: '默认', effMinimal: '最低', effLow: '低', effMedium: '中', effHigh: '高', effXhigh: '极高',
			envTitle: '运行环境', envDesc: '自动查找嘉立创EDA 专业版命令行、开着的窗口和最近的工程。找不到时可以手动指定。',
			lcTitle: '嘉立创EDA 专业版', lcFound: '已找到 {0}', lcMissing: '没有找到 lceda-pro', rescan: '重新扫描', scanning: '扫描中', scannedIn: '{0} 秒前扫描 · 用时 {1} ms',
			auto: '自动选择', autoSub: '按 PATH、安装目录、注册表的顺序用第一个能用的', manualPath: 'lceda-pro 可执行文件的完整路径', verify: '验证', verifying: '验证中',
			srcFlag: '命令行', srcConfig: '已选', srcEnv: 'MAGPIE_LCEDA', srcPath: 'PATH', srcDir: '安装目录', srcRegistry: '注册表', srcManual: '手动',
			sessTitle: '开着的嘉立创窗口', sessDesc: '用 magpie agent --session 接上，不另开窗口', noSessions: '没有开着的窗口', copyCmd: '复制命令', copied: '命令已复制',
			originUser: '用户打开', originCli: '命令行打开', headless: '无界面',
			projTitle: '最近的工程', projDesc: '从会话记录、文档/LCEDA-Pro、桌面和当前目录里浅找 .eprj3', noProjects: '没有找到 .eprj3 工程', fromSession: '最近打开',
			prefTitle: '偏好', lang: '界面语言',
			pxTitle: '网络代理', pxDesc: '有的渠道要走代理才能连上。渠道卡片里还可以单独设成直连或别的代理。', pxSystem: '跟随系统', pxManual: '手动', pxOff: '关闭',
			pxSystemSub: '用 Windows 系统代理，没有就用 HTTPS_PROXY 等环境变量', pxOffSub: '全部直连', pxAddr: '代理地址', pxPlaceholder: 'localhost:7897', pxNormalized: '将保存为 {0}',
			pxFoundSystem: 'Windows 系统代理', pxFoundEnv: '环境变量', pxFoundPort: '本机端口 {0}', pxNone: '没有检测到系统代理或环境变量', pxBypass: '不走代理：{0}', pxUse: '使用',
			pxTest: '测试代理', pxTesting: '测试中', pxOk: '可用 · {0} ms', pxFail: '失败 · {0} ms：', pxLocal: '127.0.0.1 和 localhost 始终直连',
			chProxy: '代理', chInherit: '跟随全局', chDirect: '直连', chCustom: '指定',
			aboutTitle: '关于', aboutDesc: '配置页只在本机运行。', version: '版本', configFile: '配置文件', security: '安全', securityText: '只监听 127.0.0.1，地址里带一次性令牌，每个请求都要校验；非本机 Host 一律拒绝。API Key 不会回传到页面。',
			commands: '命令', cmdConfig: '打开这个配置页', cmdAgent: '打开工程和设计助手对话；不给工程时从窗口和最近工程里选', cmdSlashConfig: '对话里打开配置页', cmdTeam: '看各角色用的模型和推理强度',
			cmdModel: '换模型，角色默认主设计师', cmdEffort: '改推理强度', cmdProxy: '看各角色走哪条路、改代理；不带参数用菜单选', cmdFlagProxy: '只改这次运行的代理（off 直连、system 跟随系统）', cmdFlagEffort: '只改这次运行的主设计师推理强度',
			unsaved: '有未保存的修改', discard: '放弃', save: '保存', saving: '保存中', saved: '已保存', saveFailed: '保存失败：', fixErrors: '有字段需要修改', loadFailed: '读取配置失败：',
			justNow: '刚刚', minutesAgo: '{0} 分钟前', hoursAgo: '{0} 小时前', daysAgo: '{0} 天前',
		},
		en: {
			title: 'Magpie · Settings', brandSub: 'EasyEDA design assistant', pageTitle: 'Settings', pageSub: 'Model channels, team roles and runtime. A running magpie agent picks up saved changes from its next task.',
			navChannels: 'Channels', navRoles: 'Roles', navEnv: 'Runtime', navMemory: 'Memory & rules', navParts: 'My parts', navAbout: 'About',
			partsTitle: 'My parts', partsDesc: 'Parts you have on hand or want to use first, plus your selection preferences. Sent to the AI every conversation: it prefers these when selecting, and does not ask about their stock (you supply them).',
			partsSearchHint: 'Part number or LCSC code, e.g. TP4056, AO3400A, C8734', partsSearch: 'Search JLC', partsSearching: 'Searching…', partsAdd: 'Add', partsAdded: 'In my parts',
			partsNoResult: 'Nothing found; try another spelling', partsSourceStock: 'From {0}; stock is JLCPCB assembly stock', partsSourceRef: 'From {0}; stock is not assembly stock, for reference only',
			partsMine: 'My registered parts', partsEmpty: 'No parts yet. Search above and click Add.', partsQty: 'Qty', partsNote: 'Note, e.g. have a reel, use first', partsRemove: 'Remove',
			partsStockN: 'stock {0}', partsStockOut: 'out of stock',
			partsNotes: 'Selection preferences', partsNotesHint: 'e.g. passives 0603 basic library first; LDO AMS1117; no BGA; LEDs 0805',
			clsBasic: 'Basic', clsPreferred: 'Preferred', clsExtended: 'Extended',
			memTitle: 'Memory & rules', memDesc: 'Sent to the AI with every conversation. Team rules apply to every project; project memory only to the selected one. What the AI saves with remember lands here too.',
			memTeam: 'Team rules', memTeamHint: 'e.g. decoupling caps next to power pins, no vias in pads, silkscreen text at least 0.8mm', memProject: 'Project memory', memProjectHint: 'Preferences and decisions for this project',
			memShared: 'Shared project rules', memSharedHint: '.magpie/memory.md in the project folder, committed with the project; wins over personal notes (read-only here)', memNoProject: 'No projects with memory yet; projects you open show up here',
			memOver: 'Over the {0}-character limit', memCurrent: ' (current)', ckptLabel: 'Checkpoint before edits', ckptHint: 'Before the first edit of each turn the project is saved and its files copied; /undo goes back, /diff shows what changed',
			themeSystem: 'System', themeLight: 'Light', themeDark: 'Dark',
			chTitle: 'Channels', chDesc: 'Each channel is one model vendor or relay. Enter the API key, fetch models and tick the ones to use. Keys stay in the local config file; this page only sees their ends.',
			addChannel: 'Add channel', custom: 'Custom', customSub: 'Any OpenAI-compatible API', noChannels: 'No channels yet. Use "Add channel" to start from a common vendor.',
			name: 'Name', kind: 'API type', baseUrl: 'Base URL', apiKey: 'API key', keySaved: 'Saved {0}; leave empty to keep', keyNew: 'Paste API key',
			showKey: 'Show', hideKey: 'Hide', nameRequired: 'Name is required', urlInvalid: 'Must start with http:// or https://', keyMissing: 'No API key yet',
			defaultUrl: 'Empty uses the official endpoint', cacheKey: 'Send cache key', cacheKeyHint: 'prompt_cache_key, honoured by OpenAI and most relays',
			models: 'Models', fetch: 'Fetch models', fetching: 'Fetching', fetched: '{0} models', filter: 'Search models', onlyEnabled: 'Ticked only', countOf: '{0} of {1} ticked',
			noModels: 'No models yet; fetch or add one', noMatch: 'No matching models', addModel: 'Add model id', add: 'Add',
			test: 'Test', testing: 'Testing', testHint: 'Sends "Reply with OK"', okIn: 'Works · {0} ms', failIn: 'Failed · {0} ms: ',
			stUntested: 'Untested', stOk: 'Working', stFail: 'Failed', remove: 'Remove', confirmRemove: 'Confirm', modelsCount: '{0} models',
			roTitle: 'Role cards', roDesc: 'The designer is required. Other roles fall back as their card says; prefer a different vendor for the reviewer.',
			channel: 'Channel', model: 'Model', unassigned: 'Not set', pickChannel: 'Pick a channel', noEnabled: 'Tick models in a channel first', effort: 'Reasoning effort',
			effortAnthropic: 'Not adjustable for the Anthropic API yet', vision: 'Sees images', visionHint: 'Off: layout pictures go to the vision role as text', sameVendor: 'Same vendor as the designer; blind spots overlap',
			designerMissing: 'No designer yet; magpie agent falls back to environment variables', fallback: 'If unset: ', clear: 'Clear', notListed: ' (not ticked)',
			effNone: 'Default', effMinimal: 'Minimal', effLow: 'Low', effMedium: 'Medium', effHigh: 'High', effXhigh: 'Max',
			envTitle: 'Runtime', envDesc: 'Finds the EasyEDA Pro CLI, open windows and recent projects automatically. Point to it by hand if it is not found.',
			lcTitle: 'EasyEDA Pro', lcFound: 'Found {0}', lcMissing: 'lceda-pro not found', rescan: 'Rescan', scanning: 'Scanning', scannedIn: 'Scanned {0}s ago · took {1} ms',
			auto: 'Automatic', autoSub: 'First working one from PATH, install folders, registry', manualPath: 'Full path to the lceda-pro executable', verify: 'Verify', verifying: 'Verifying',
			srcFlag: 'flag', srcConfig: 'selected', srcEnv: 'MAGPIE_LCEDA', srcPath: 'PATH', srcDir: 'install folder', srcRegistry: 'registry', srcManual: 'manual',
			sessTitle: 'Open EasyEDA windows', sessDesc: 'Attach with magpie agent --session instead of opening another', noSessions: 'No open windows', copyCmd: 'Copy command', copied: 'Command copied',
			originUser: 'opened by user', originCli: 'opened by CLI', headless: 'headless',
			projTitle: 'Recent projects', projDesc: 'Shallow search of session history, Documents/LCEDA-Pro, Desktop and the current folder', noProjects: 'No .eprj3 projects found', fromSession: 'recent',
			prefTitle: 'Preferences', lang: 'Language',
			pxTitle: 'Network proxy', pxDesc: 'Some channels are only reachable through a proxy. Each channel card can also go direct or use its own proxy.', pxSystem: 'System', pxManual: 'Manual', pxOff: 'Off',
			pxSystemSub: 'Windows system proxy, else HTTPS_PROXY and friends', pxOffSub: 'Everything direct', pxAddr: 'Proxy address', pxPlaceholder: 'localhost:7897', pxNormalized: 'Will be saved as {0}',
			pxFoundSystem: 'Windows system proxy', pxFoundEnv: 'Environment', pxFoundPort: 'Local port {0}', pxNone: 'No system proxy or proxy environment variables found', pxBypass: 'Bypass: {0}', pxUse: 'Use',
			pxTest: 'Test proxy', pxTesting: 'Testing', pxOk: 'Works · {0} ms', pxFail: 'Failed · {0} ms: ', pxLocal: '127.0.0.1 and localhost always go direct',
			chProxy: 'Proxy', chInherit: 'Global', chDirect: 'Direct', chCustom: 'Custom',
			aboutTitle: 'About', aboutDesc: 'This page runs only on this computer.', version: 'Version', configFile: 'Config file', security: 'Security', securityText: 'Listens on 127.0.0.1 only with a one-time token checked on every request; other Host headers are refused. API keys never come back to the page.',
			commands: 'Commands', cmdConfig: 'Open this page', cmdAgent: 'Open a project and chat; without one, pick from windows and recent projects', cmdSlashConfig: 'Open this page from the chat', cmdTeam: 'Show models and effort per role',
			cmdModel: 'Switch model; role defaults to designer', cmdEffort: 'Change reasoning effort', cmdProxy: 'Show the route of each role and change the proxy; menu without arguments', cmdFlagProxy: 'Proxy for this run only (off, system or an address)', cmdFlagEffort: 'Designer effort for this run only',
			unsaved: 'Unsaved changes', discard: 'Discard', save: 'Save', saving: 'Saving', saved: 'Saved', saveFailed: 'Save failed: ', fixErrors: 'Some fields need fixing', loadFailed: 'Could not load settings: ',
			justNow: 'just now', minutesAgo: '{0} min ago', hoursAgo: '{0} h ago', daysAgo: '{0} d ago',
		},
	};
	var lang = 'zh';
	function t(key) {
		var args = Array.prototype.slice.call(arguments, 1);
		var s = (TEXT[lang] && TEXT[lang][key]) || TEXT.zh[key] || key;
		return s.replace(/\{(\d)\}/g, function (_, i) { return String(args[Number(i)]); });
	}

	// ---------- 图标（简单线条） ----------
	var ICONS = {
		box: '<path d="M3.5 7.5 12 3l8.5 4.5v9L12 21l-8.5-4.5z"/><path d="M3.5 7.5 12 12l8.5-4.5M12 12v9"/>',
		plug: '<path d="M9 7V3M15 7V3M7 7h10v4a5 5 0 0 1-10 0V7zM12 16v5"/>',
		users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6.5 6.5 0 0 1 3.5 6"/>',
		cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/><path d="M9 2.5V6M15 2.5V6M9 18v3.5M15 18v3.5M2.5 9H6M2.5 15H6M18 9h3.5M18 15h3.5"/>',
		info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
		sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
		moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
		monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
		chevron: '<path d="M9 6l6 6-6 6"/>',
		plus: '<path d="M12 5v14M5 12h14"/>',
		search: '<circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/>',
		eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
		eyeOff: '<path d="M3 3l18 18M10.6 5.1A10.7 10.7 0 0 1 12 5c6.4 0 10 7 10 7a17.4 17.4 0 0 1-3.2 4.1M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7c1.9 0 3.6-.6 5-1.5M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
		refresh: '<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4"/>',
		copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/>',
		trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/>',
		check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
		alert: '<path d="M12 3l9.5 17h-19L12 3z"/><path d="M12 10v4M12 17.5h.01"/>',
		pen: '<path d="M4 20l4-1 11-11a2.1 2.1 0 0 0-3-3L5 16l-1 4z"/><path d="M14 7l3 3"/>',
		shield: '<path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6l8-3z"/><path d="M8.5 12l2.5 2.5 4.5-5"/>',
		book: '<path d="M4 5a2 2 0 0 1 2-2h13v15H6a2 2 0 0 0-2 2V5z"/><path d="M4 20a2 2 0 0 0 2 2h13v-4M9 7h6M9 11h4"/>',
		image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>',
		window: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01M10 6.5h.01"/>',
		folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>',
		terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12 15h5"/>',
		globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
		logo: '<path d="M4 15c3-1 5-4 6-8 2 3 5 4 10 4-3 2-5 5-6 9-2-3-5-4-10-5z"/>',
	};
	function icon(name) {
		var span = document.createElement('span');
		span.innerHTML = '<svg class="i" viewBox="0 0 24 24" aria-hidden="true">' + (ICONS[name] || '') + '</svg>';
		return span.firstChild;
	}

	// ---------- DOM 小工具 ----------
	function h(tag, attrs) {
		var node = document.createElement(tag);
		attrs = attrs || {};
		Object.keys(attrs).forEach(function (k) {
			var v = attrs[k];
			if (v === undefined || v === null || v === false)
				return;
			if (k.slice(0, 2) === 'on')
				node.addEventListener(k.slice(2), v);
			else if (k === 'class')
				node.className = v;
			else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'hidden' || k === 'value')
				node[k] = v;
			else
				node.setAttribute(k, v === true ? '' : v);
		});
		for (var i = 2; i < arguments.length; i++)
			append(node, arguments[i]);
		return node;
	}
	function append(node, c) {
		if (c === undefined || c === null || c === false)
			return;
		if (Array.isArray(c))
			c.forEach(function (x) { append(node, x); });
		else
			node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
	}
	/** 清空再放进去；数组会展开（replaceChildren 不认数组） */
	function fill(node) {
		node.textContent = '';
		for (var i = 1; i < arguments.length; i++)
			append(node, arguments[i]);
		return node;
	}
	function $(id) { return document.getElementById(id); }
	function spinner() { return h('span', { class: 'spinner', 'aria-hidden': 'true' }); }
	function button(label, opts) {
		opts = opts || {};
		return h('button', { type: 'button', class: 'btn ' + (opts.cls || ''), disabled: opts.disabled || opts.busy, onclick: opts.onclick, title: opts.title, 'aria-label': opts.aria },
			opts.busy ? spinner() : (opts.icon ? icon(opts.icon) : null), label);
	}
	function seg(options, current, onpick, disabled) {
		return h('div', { class: 'seg', role: 'group' }, options.map(function (o) {
			return h('button', { type: 'button', 'aria-pressed': String(o[0] === current), disabled: disabled, onclick: function () { onpick(o[0]); } }, o[1]);
		}));
	}
	function sw(label, checked, onchange, disabled) {
		return h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: checked, disabled: disabled, onchange: function (e) { onchange(e.target.checked); } }), h('span', { class: 'track' }), label);
	}

	async function api(path, body) {
		var res = await fetch(path, {
			method: body === undefined ? 'GET' : 'POST',
			headers: body === undefined ? { 'x-magpie-token': token } : { 'x-magpie-token': token, 'content-type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		var data = {};
		try { data = await res.json(); }
		catch (e) {}
		if (!res.ok)
			throw new Error(data.error || ('HTTP ' + res.status));
		return data;
	}

	// ---------- 状态 ----------
	var presets = [];
	var roleCards = [];
	var meta = { path: '', version: '' };
	var config = { version: 1, channels: [], roles: {} };
	var pristine = '';
	var saving = false;
	var showErrors = false;
	var ui = {};
	var env = { report: null, busy: false, manual: '', verifying: false, verifyResult: null, error: '' };
	var px = { input: null, msg: '', msgKind: 'hint', testing: false, result: '', ok: false };
	var EFFORTS = ['', 'minimal', 'low', 'medium', 'high', 'xhigh'];

	function chUi(id) {
		if (!ui[id])
			ui[id] = { open: false, filter: '', onlyEnabled: false, status: 'untested', result: '', fetching: false, testing: false, testModel: '', showKey: false, armed: false };
		return ui[id];
	}
	function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
	function vendorOf(c) {
		if (c.baseUrl) {
			try { return new URL(c.baseUrl).hostname.replace(/^api\./, ''); }
			catch (e) {}
		}
		return c.kind === 'anthropic' ? 'anthropic.com' : 'openai.com';
	}
	function kindLabel(kind) { return kind === 'anthropic' ? 'Anthropic' : kind === 'responses' ? 'Responses' : 'OpenAI'; }
	function effortLabel(e) { return t({ '': 'effNone', minimal: 'effMinimal', low: 'effLow', medium: 'effMedium', high: 'effHigh', xhigh: 'effXhigh' }[e || '']); }

	/** 发给服务端的形状：去掉页面自己的字段，没改的 key 发回打码的样子 */
	function wireChannel(c) {
		var out = {};
		Object.keys(c).forEach(function (k) { if (k !== 'savedKey') out[k] = c[k]; });
		out.apiKey = c.apiKey || c.savedKey || '';
		return out;
	}
	function serialize() {
		var out = { version: 1, channels: config.channels.map(wireChannel), roles: config.roles };
		if (config.lceda)
			out.lceda = config.lceda;
		if (config.lang)
			out.lang = config.lang;
		if (config.proxy)
			out.proxy = config.proxy;
		if (config.checkpoints)
			out.checkpoints = config.checkpoints;
		if (config.parts && (config.parts.items.length || config.parts.notes))
			out.parts = config.parts;
		return out;
	}
	function adopt(next) {
		config = next;
		config.roles = config.roles || {};
		config.parts = config.parts || { items: [] };
		config.parts.items = config.parts.items || [];
		config.channels.forEach(function (c) {
			c.savedKey = c.apiKey || undefined;
			c.apiKey = '';
		});
		lang = config.lang || 'zh';
		pristine = JSON.stringify(serialize());
	}
	function isDirty() { return JSON.stringify(serialize()) !== pristine || memoryDirty(); }

	function channelErrors(c) {
		var e = {};
		if (!c.name || !c.name.trim())
			e.name = t('nameRequired');
		if (c.baseUrl && !/^https?:\/\/\S+$/i.test(c.baseUrl))
			e.baseUrl = t('urlInvalid');
		return e;
	}
	function hasErrors() { return config.channels.some(function (c) { return Object.keys(channelErrors(c)).length > 0; }); }

	// ---------- 提示与保存条 ----------
	var toastTimer;
	function toast(text, kind) {
		var n = $('toast');
		fill(n, icon(kind === 'err' ? 'alert' : 'check'), h('span', {}, text));
		n.className = 'toast show ' + (kind || 'ok');
		clearTimeout(toastTimer);
		toastTimer = setTimeout(function () { n.className = 'toast'; }, kind === 'err' ? 6000 : 2600);
	}
	function changed() { renderBar(); }
	function renderBar() {
		var dirty = isDirty();
		var bar = $('savebar');
		bar.className = 'savebar' + (dirty || saving ? ' show' : '');
		fill(bar.firstChild,
			h('div', { class: 'text' }, h('span', { class: 'dot warn' }), t('unsaved')),
			button(t('discard'), { cls: 'ghost', disabled: saving, onclick: discard }),
			button(saving ? t('saving') : t('save'), { cls: 'primary', busy: saving, onclick: save }),
		);
	}
	async function save() {
		if (memoryOver()) {
			toast(t('memOver', mem.limit), 'err');
			return;
		}
		if (hasErrors()) {
			showErrors = true;
			config.channels.forEach(function (c) { if (Object.keys(channelErrors(c)).length) chUi(c.id).open = true; });
			renderChannels();
			toast(t('fixErrors'), 'err');
			return;
		}
		saving = true;
		renderBar();
		try {
			var body = serialize();
			body.channels = body.channels.filter(function (c) { return c.apiKey || c.baseUrl; });
			var r = await api('/api/config', { config: body });
			adopt(r.config);
			if (memoryDirty())
				adoptMemory(await api('/api/memory', memoryBody()));
			showErrors = false;
			saving = false;
			renderAll();
			toast(t('saved'), 'ok');
		}
		catch (e) {
			saving = false;
			renderBar();
			toast(t('saveFailed') + e.message, 'err');
		}
	}
	async function discard() {
		try {
			var r = await api('/api/config');
			adopt(r.config);
			adoptMemory(await api('/api/memory'));
			showErrors = false;
			renderAll();
		}
		catch (e) {
			toast(t('loadFailed') + e.message, 'err');
		}
	}

	// ---------- 导航 ----------
	var SECTIONS = [['channels', 'navChannels', 'plug'], ['roles', 'navRoles', 'users'], ['env', 'navEnv', 'cpu'], ['memory', 'navMemory', 'book'], ['parts', 'navParts', 'box'], ['about', 'navAbout', 'info']];
	var theme = 'system';
	try { theme = localStorage.getItem('magpie-theme') || 'system'; }
	catch (e) {}
	function applyTheme() {
		if (theme === 'system')
			document.documentElement.removeAttribute('data-theme');
		else
			document.documentElement.setAttribute('data-theme', theme);
	}
	function renderNav() {
		var next = theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system';
		var themeName = { system: t('themeSystem'), light: t('themeLight'), dark: t('themeDark') }[theme];
		fill($('nav'),
			h('div', { class: 'brand' }, h('div', { class: 'brand-mark' }, icon('logo')), h('div', { class: 'brand-text' }, h('div', { class: 'brand-name' }, lang === 'zh' ? '灵鹊' : 'Magpie'), h('div', { class: 'brand-sub' }, t('brandSub')))),
			SECTIONS.map(function (s) { return h('a', { href: '#' + s[0], 'data-nav': s[0] }, icon(s[2]), t(s[1])); }),
			h('div', { class: 'nav-foot' }, button(h('span', { class: 'theme-label' }, themeName), { title: themeName, aria: themeName, cls: 'ghost sm', icon: theme === 'dark' ? 'moon' : theme === 'light' ? 'sun' : 'monitor', onclick: function () {
				theme = next;
				try { localStorage.setItem('magpie-theme', theme); }
				catch (e) {}
				applyTheme();
				renderNav();
				markNav();
			} })),
		);
		markNav();
	}
	function markNav() {
		var current = SECTIONS[0][0];
		SECTIONS.forEach(function (s) {
			var el = $(s[0]);
			if (el && el.getBoundingClientRect().top < 160)
				current = s[0];
		});
		if (window.innerHeight + window.scrollY >= document.body.scrollHeight - 4)
			current = SECTIONS[SECTIONS.length - 1][0];
		document.querySelectorAll('[data-nav]').forEach(function (a) { a.classList.toggle('active', a.getAttribute('data-nav') === current); });
	}
	addEventListener('scroll', markNav, { passive: true });

	// ---------- 页面骨架 ----------
	function blockHead(titleKey, descKey, actions) {
		return h('div', { class: 'block-head' }, h('div', {}, h('h2', {}, t(titleKey)), h('p', {}, t(descKey))), actions || null);
	}
	function renderMain() {
		document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
		document.title = t('title');
		fill($('main'),
			h('h1', { class: 'page-title' }, t('pageTitle')),
			h('p', { class: 'page-sub' }, t('pageSub')),
			h('section', { class: 'block', id: 'channels' }),
			h('section', { class: 'block', id: 'roles' }),
			h('section', { class: 'block', id: 'env' }),
			h('section', { class: 'block', id: 'memory' }),
			h('section', { class: 'block', id: 'parts' }),
			h('section', { class: 'block', id: 'about' }),
		);
	}
	function renderAll() {
		renderNav();
		renderMain();
		renderChannels();
		renderRoles();
		renderEnv();
		renderMemory();
		renderParts();
		renderAbout();
		renderBar();
		markNav();
	}

	// ---------- 渠道 ----------
	var menuOpen = false;
	function renderChannels() {
		var menu = h('div', { class: 'menu', hidden: !menuOpen, role: 'menu' }, presets.map(function (p) {
			return h('button', { type: 'button', role: 'menuitem', onclick: function () { addPreset(p); } },
				p.name || t('custom'), h('small', {}, p.id === 'custom' ? t('customSub') : kindLabel(p.kind)));
		}));
		var add = h('div', { class: 'menu-wrap' }, button(t('addChannel'), { cls: 'primary', icon: 'plus', onclick: function (e) {
			e.stopPropagation();
			menuOpen = !menuOpen;
			renderChannels();
		} }), menu);
		var list = config.channels.length
			? config.channels.map(channelCard)
			: h('div', { class: 'card' }, h('div', { class: 'empty' }, t('noChannels')));
		fill($('channels'), blockHead('chTitle', 'chDesc', add), list);
	}
	document.addEventListener('click', function (e) {
		if (menuOpen && !e.target.closest('.menu-wrap')) {
			menuOpen = false;
			renderChannels();
		}
	});
	document.addEventListener('keydown', function (e) {
		if (e.key === 'Escape' && menuOpen) {
			menuOpen = false;
			renderChannels();
		}
	});
	function addPreset(p) {
		var c = { id: newId(), name: p.name || t('custom'), kind: p.kind, apiKey: '', models: p.model ? [{ id: p.model }] : [], enabled: p.model ? [p.model] : [] };
		if (p.baseUrl)
			c.baseUrl = p.baseUrl;
		if (p.cacheKey)
			c.cacheKey = true;
		config.channels.push(c);
		chUi(c.id).open = true;
		menuOpen = false;
		renderChannels();
		renderRoles();
		changed();
		var input = document.querySelector('[data-channel="' + c.id + '"] [data-field="apiKey"]');
		if (input)
			input.focus();
	}
	function statusOf(c) {
		var s = chUi(c.id);
		if (s.status === 'ok')
			return h('span', { class: 'status' }, h('span', { class: 'dot ok' }), t('stOk'));
		if (s.status === 'fail')
			return h('span', { class: 'status' }, h('span', { class: 'dot err' }), t('stFail'));
		return h('span', { class: 'status' }, h('span', { class: 'dot' }), t('stUntested'));
	}
	function channelCard(c) {
		var s = chUi(c.id);
		var card = h('div', { class: 'card channel' + (s.open ? ' open' : ''), 'data-channel': c.id });
		var nameEl = h('span', { class: 'name' }, c.name || t('custom'));
		var head = h('div', { class: 'card-head', tabindex: '0', role: 'button', 'aria-expanded': String(s.open), onclick: toggle, onkeydown: function (e) {
			if (e.key === 'Enter' || e.key === ' ') {
				e.preventDefault();
				toggle();
			}
		} },
			icon('chevron'), nameEl, h('span', { class: 'badge' }, kindLabel(c.kind)),
			h('span', { class: 'sub' }, t('modelsCount', c.enabled.length)),
			h('span', { class: 'spacer' }), statusOf(c));
		head.firstChild.classList.add('chev');
		function toggle() {
			s.open = !s.open;
			card.replaceWith(channelCard(c));
		}
		card.appendChild(head);
		if (s.open)
			card.appendChild(channelBody(c, nameEl));
		return card;
	}
	function fieldMsg(text, kind) { return text ? h('div', { class: 'msg ' + kind }, text) : null; }
	function channelBody(c, nameEl) {
		var s = chUi(c.id);
		var errs = channelErrors(c);
		var body = h('div', { class: 'card-body split' });
		function msgSlot(key) { return h('div', { 'data-msg': key }); }
		function revalidate() {
			var e = channelErrors(c);
			['name', 'baseUrl'].forEach(function (k) {
				var slot = body.querySelector('[data-msg="' + k + '"]');
				var input = body.querySelector('[data-field="' + k + '"]');
				var show = e[k] && (showErrors || input === document.activeElement || input.dataset.touched);
				fill(slot, show ? fieldMsg(e[k], 'err') : (k === 'baseUrl' && !c.baseUrl ? fieldMsg(t('defaultUrl'), 'hint') : ''));
				input.classList.toggle('invalid', !!show);
			});
			var keySlot = body.querySelector('[data-msg="apiKey"]');
			fill(keySlot, !c.apiKey && !c.savedKey ? fieldMsg(t('keyMissing'), 'warn') : '');
		}
		function touched(e) { e.target.dataset.touched = '1'; revalidate(); }

		var keyInput = h('input', { class: 'input mono', type: s.showKey ? 'text' : 'password', autocomplete: 'off', spellcheck: 'false', 'data-field': 'apiKey', value: c.apiKey,
			placeholder: c.savedKey ? t('keySaved', c.savedKey) : t('keyNew'),
			oninput: function (e) { c.apiKey = e.target.value.trim(); revalidate(); changed(); } });
		var eye = button('', { cls: 'icon', icon: s.showKey ? 'eyeOff' : 'eye', aria: s.showKey ? t('hideKey') : t('showKey'), title: s.showKey ? t('hideKey') : t('showKey'), onclick: function () {
			s.showKey = !s.showKey;
			keyInput.type = s.showKey ? 'text' : 'password';
			fill(eye, icon(s.showKey ? 'eyeOff' : 'eye'));
			eye.title = s.showKey ? t('hideKey') : t('showKey');
		} });

		append(body, h('div', { class: 'fields' },
			h('label', { class: 'field' }, h('span', { class: 'label' }, t('name')),
				h('input', { class: 'input', type: 'text', 'data-field': 'name', value: c.name, oninput: function (e) {
					c.name = e.target.value;
					nameEl.textContent = c.name || t('custom');
					revalidate();
					renderRoles();
					changed();
				}, onblur: touched }), msgSlot('name')),
			h('div', { class: 'field' }, h('span', { class: 'label' }, t('kind')),
				seg([['openai', 'OpenAI'], ['responses', 'Responses'], ['anthropic', 'Anthropic']], c.kind, function (k) {
					c.kind = k;
					if (k === 'anthropic')
						delete c.cacheKey;
					renderChannels();
					renderRoles();
					changed();
				})),
			h('label', { class: 'field' }, h('span', { class: 'label' }, t('baseUrl')),
				h('input', { class: 'input mono', type: 'text', spellcheck: 'false', 'data-field': 'baseUrl', value: c.baseUrl || '', placeholder: c.kind === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1', oninput: function (e) {
					var v = e.target.value.trim();
					if (v)
						c.baseUrl = v;
					else
						delete c.baseUrl;
					revalidate();
					renderRoles();
					changed();
				}, onblur: touched }), msgSlot('baseUrl')),
			h('label', { class: 'field' }, h('span', { class: 'label' }, t('apiKey')), h('div', { class: 'with-btn' }, keyInput, eye), msgSlot('apiKey')),
		));
		if (c.kind !== 'anthropic') {
			append(body, h('div', { class: 'row', style: 'margin-top:16px' },
				sw(t('cacheKey'), !!c.cacheKey, function (on) {
					if (on)
						c.cacheKey = true;
					else
						delete c.cacheKey;
					changed();
				}), h('span', { class: 'sub' }, t('cacheKeyHint'))));
		}

		// 代理
		var proxyMode = !c.proxy ? 'inherit' : c.proxy === 'off' ? 'off' : 'custom';
		var proxyMsg = h('div', {});
		var proxyResult = h('span', { class: 'sub' });
		var proxyInput = h('input', { class: 'input mono', type: 'text', spellcheck: 'false', placeholder: t('pxPlaceholder'), value: proxyMode === 'custom' ? c.proxy : (s.proxyDraft || ''), style: 'flex:1 1 200px;width:auto', hidden: proxyMode !== 'custom' && !s.proxyCustom,
			onblur: function () { checkChannelProxy(); }, onkeydown: function (e) { if (e.key === 'Enter') checkChannelProxy(); } });
		async function checkChannelProxy() {
			var v = proxyInput.value.trim();
			s.proxyDraft = v;
			if (!v)
				return;
			try {
				var r = await api('/api/proxy/check', { url: v });
				c.proxy = r.url;
				proxyInput.value = r.url;
				fill(proxyMsg, r.url !== v ? fieldMsg(t('pxNormalized', r.url), 'hint') : '');
				proxyInput.classList.remove('invalid');
				changed();
			}
			catch (e) {
				fill(proxyMsg, fieldMsg(e.message, 'err'));
				proxyInput.classList.add('invalid');
			}
		}
		append(body, h('div', { class: 'row', style: 'margin-top:16px' },
			h('span', { class: 'label sub', style: 'min-width:48px' }, t('chProxy')),
			seg([['inherit', t('chInherit')], ['off', t('chDirect')], ['custom', t('chCustom')]], s.proxyCustom ? 'custom' : proxyMode, function (m) {
				s.proxyCustom = m === 'custom';
				if (m === 'inherit')
					delete c.proxy;
				else if (m === 'off')
					c.proxy = 'off';
				else if (c.proxy === 'off' || !c.proxy)
					delete c.proxy;
				rerenderChannel(c);
				changed();
				if (m === 'custom') {
					var el = document.querySelector('[data-channel="' + c.id + '"] [data-proxy-input]');
					if (el)
						el.focus();
				}
			}),
			proxyInput,
			button(s.proxyTesting ? t('pxTesting') : t('pxTest'), { cls: 'sm', busy: s.proxyTesting, icon: 'globe', onclick: async function () {
				s.proxyTesting = true;
				rerenderChannel(c);
				try {
					var r = await api('/api/proxy/test', { channel: wireChannel(c), proxy: config.proxy || null });
					s.proxyResult = (r.ok ? t('pxOk', r.latency) : t('pxFail', r.latency) + r.error) + ' · ' + r.route;
					s.proxyOk = r.ok;
				}
				catch (e) {
					s.proxyResult = e.message;
					s.proxyOk = false;
				}
				s.proxyTesting = false;
				rerenderChannel(c);
			} }),
		));
		proxyInput.setAttribute('data-proxy-input', '1');
		if (s.proxyResult)
			proxyResult = h('div', { class: 'result ' + (s.proxyOk ? 'ok' : 'err'), style: 'margin-top:8px' }, s.proxyResult);
		append(body, proxyMsg);
		append(body, s.proxyResult ? proxyResult : null);

		// 模型列表
		var listBox = h('div', { class: 'models' });
		var countEl = h('span', { class: 'sub' });
		function renderList() {
			var q = s.filter.toLowerCase();
			var rows = c.models.filter(function (m) {
				return (!s.onlyEnabled || c.enabled.indexOf(m.id) >= 0) && (!q || m.id.toLowerCase().indexOf(q) >= 0 || (m.name || '').toLowerCase().indexOf(q) >= 0);
			});
			countEl.textContent = t('countOf', c.enabled.length, c.models.length);
			if (!rows.length) {
				fill(listBox, h('div', { class: 'empty' }, c.models.length ? t('noMatch') : t('noModels')));
				return;
			}
			fill(listBox, rows.slice(0, 500).map(function (m) {
				return h('label', { class: 'model-row' },
					h('input', { type: 'checkbox', class: 'check', checked: c.enabled.indexOf(m.id) >= 0, onchange: function (e) {
						if (e.target.checked) {
							if (c.enabled.indexOf(m.id) < 0)
								c.enabled.push(m.id);
						}
						else {
							c.enabled = c.enabled.filter(function (x) { return x !== m.id; });
						}
						countEl.textContent = t('countOf', c.enabled.length, c.models.length);
						var head = body.parentNode && body.parentNode.querySelector('.card-head .sub');
						if (head)
							head.textContent = t('modelsCount', c.enabled.length);
						renderRoles();
						renderTest();
						changed();
					} }),
					h('span', { class: 'id' }, m.id),
					m.name && m.name !== m.id ? h('span', { class: 'nm' }, m.name) : null,
					h('span', { class: 'spacer' }),
					m.contextWindow ? h('span', { class: 'badge' }, Math.round(m.contextWindow / 1000) + 'k') : null);
			}));
		}
		var manual = h('input', { class: 'input mono', type: 'text', spellcheck: 'false', placeholder: t('addModel'), style: 'flex:1 1 200px;width:auto', onkeydown: function (e) {
			if (e.key === 'Enter')
				addManual();
		} });
		function addManual() {
			var id = manual.value.trim();
			if (!id)
				return;
			if (!c.models.some(function (m) { return m.id === id; }))
				c.models.push({ id: id });
			if (c.enabled.indexOf(id) < 0)
				c.enabled.push(id);
			manual.value = '';
			renderList();
			renderRoles();
			renderTest();
			changed();
		}
		append(body, h('div', { class: 'toolbar' },
			h('div', { class: 'search' }, icon('search'), h('input', { class: 'input', type: 'search', placeholder: t('filter'), value: s.filter, oninput: function (e) { s.filter = e.target.value; renderList(); } })),
			sw(t('onlyEnabled'), s.onlyEnabled, function (on) { s.onlyEnabled = on; renderList(); }),
			countEl,
			h('span', { class: 'spacer' }),
			button(s.fetching ? t('fetching') : t('fetch'), { busy: s.fetching, icon: 'refresh', onclick: function () { fetchModels(c); } }),
		));
		append(body, listBox);
		append(body, h('div', { class: 'row', style: 'margin-top:8px' }, manual, button(t('add'), { onclick: addManual })));
		renderList();

		// 测试和删除
		var testBox = h('div', { class: 'test-line' });
		function renderTest() {
			if (c.enabled.indexOf(s.testModel) < 0)
				s.testModel = c.enabled[0] || '';
			var pick = h('select', { class: 'select', 'aria-label': t('model'), disabled: !c.enabled.length, onchange: function (e) { s.testModel = e.target.value; } },
				c.enabled.map(function (m) { return h('option', { value: m, selected: m === s.testModel }, m); }));
			var remove = button(s.armed ? t('confirmRemove') : t('remove'), { cls: 'danger ghost' + (s.armed ? ' armed' : ''), icon: 'trash', onclick: function () {
				if (!s.armed) {
					s.armed = true;
					renderTest();
					setTimeout(function () {
						if (s.armed) {
							s.armed = false;
							renderTest();
						}
					}, 3000);
					return;
				}
				config.channels = config.channels.filter(function (x) { return x !== c; });
				Object.keys(config.roles).forEach(function (r) {
					if (config.roles[r] && config.roles[r].channel === c.id)
						delete config.roles[r];
				});
				renderChannels();
				renderRoles();
				changed();
			} });
			fill(testBox,
				pick,
				button(s.testing ? t('testing') : t('test'), { busy: s.testing, disabled: !c.enabled.length, title: t('testHint'), onclick: function () { testChannel(c); } }),
				s.result ? h('span', { class: 'result ' + (s.status === 'ok' ? 'ok' : 'err') }, s.result) : h('span', { class: 'sub' }, t('testHint')),
				h('span', { class: 'spacer' }),
				remove,
			);
		}
		renderTest();
		append(body, testBox);
		setTimeout(revalidate);
		return body;
	}
	function rerenderChannel(c) {
		var old = document.querySelector('[data-channel="' + c.id + '"]');
		if (old)
			old.replaceWith(channelCard(c));
	}
	async function fetchModels(c) {
		var s = chUi(c.id);
		s.fetching = true;
		rerenderChannel(c);
		try {
			var r = await api('/api/models', { channel: wireChannel(c), proxy: config.proxy || null });
			var known = {};
			var order = [];
			c.models.forEach(function (m) { known[m.id] = m; order.push(m.id); });
			r.models.forEach(function (m) {
				var old = known[m.id];
				var next = Object.assign({}, old || {}, m);
				if (old && old.customContext) {
					next.contextWindow = old.contextWindow;
					next.customContext = true;
				}
				if (!old)
					order.push(m.id);
				known[m.id] = next;
			});
			c.models = order.map(function (id) { return known[id]; });
			s.result = t('fetched', r.models.length) + (r.route ? ' · ' + r.route : '');
			s.status = 'ok';
			changed();
		}
		catch (e) {
			s.result = e.message;
			s.status = 'fail';
		}
		s.fetching = false;
		rerenderChannel(c);
	}
	async function testChannel(c) {
		var s = chUi(c.id);
		s.testing = true;
		rerenderChannel(c);
		try {
			var r = await api('/api/test', { channel: wireChannel(c), model: s.testModel, proxy: config.proxy || null });
			s.status = r.ok ? 'ok' : 'fail';
			s.result = (r.ok ? t('okIn', r.latency) + (r.text ? ' · ' + r.text : '') : t('failIn', r.latency) + r.error) + (r.route ? ' · ' + r.route : '');
		}
		catch (e) {
			s.status = 'fail';
			s.result = e.message;
		}
		s.testing = false;
		rerenderChannel(c);
	}

	// ---------- 角色卡 ----------
	var ROLE_ICONS = { designer: 'pen', reviewer: 'shield', reader: 'book', vision: 'image' };
	function renderRoles() {
		var box = $('roles');
		if (!box)
			return;
		fill(box, blockHead('roTitle', 'roDesc'), h('div', { class: 'roles' }, roleCards.map(roleCard)));
	}
	function roleCard(card) {
		var choice = config.roles[card.id];
		var channel = choice && config.channels.find(function (c) { return c.id === choice.channel; });
		var usable = config.channels.filter(function (c) { return c.enabled.length; });
		var title = lang === 'zh' ? card.zh : card.en;
		var set = function (patch) {
			config.roles[card.id] = Object.assign({}, config.roles[card.id] || {}, patch);
			renderRoles();
			changed();
		};

		var chSelect = h('select', { class: 'select', 'aria-label': t('channel'), disabled: !usable.length && !choice, onchange: function (e) {
			if (!e.target.value) {
				delete config.roles[card.id];
				renderRoles();
				changed();
				return;
			}
			var c = config.channels.find(function (x) { return x.id === e.target.value; });
			set({ channel: c.id, model: c.enabled[0] || '' });
		} },
			h('option', { value: '' }, usable.length ? (card.id === 'designer' ? t('pickChannel') : t('unassigned')) : t('noEnabled')),
			usable.map(function (c) { return h('option', { value: c.id, selected: !!choice && choice.channel === c.id }, c.name || c.id); }),
			choice && !usable.some(function (c) { return c.id === choice.channel; }) ? h('option', { value: choice.channel, selected: true }, (channel ? channel.name : choice.channel) + t('notListed')) : null);
		var models = channel ? channel.enabled.slice() : [];
		if (choice && choice.model && models.indexOf(choice.model) < 0)
			models.push(choice.model);
		var mSelect = h('select', { class: 'select', 'aria-label': t('model'), disabled: !choice, onchange: function (e) { set({ model: e.target.value }); } },
			models.length ? null : h('option', { value: '' }, t('model')),
			models.map(function (m) { return h('option', { value: m, selected: !!choice && choice.model === m }, m + (channel && channel.enabled.indexOf(m) < 0 ? t('notListed') : '')); }));

		var anthropic = !!channel && channel.kind === 'anthropic';
		var foot = h('div', { class: 'foot' },
			h('div', { class: 'label' }, t('effort')),
			seg(EFFORTS.map(function (e) { return [e, effortLabel(e)]; }), (choice && choice.reasoning) || '', function (e) {
				var next = Object.assign({}, config.roles[card.id]);
				if (e)
					next.reasoning = e;
				else
					delete next.reasoning;
				config.roles[card.id] = next;
				renderRoles();
				changed();
			}, !choice || anthropic),
			anthropic ? h('div', { class: 'msg hint' }, t('effortAnthropic')) : null);

		var extras = [];
		if (card.id === 'designer') {
			extras.push(h('div', { class: 'row' }, sw(t('vision'), !choice || choice.vision !== false, function (on) { set({ vision: on }); }, !choice), h('span', { class: 'sub' }, t('visionHint'))));
			if (!choice)
				extras.push(h('div', { class: 'chip warn' }, icon('alert'), h('span', {}, t('designerMissing'))));
		}
		if (card.id === 'reviewer' && choice && config.roles.designer) {
			var a = channel;
			var b = config.channels.find(function (c) { return c.id === config.roles.designer.channel; });
			if (a && b && (a.id === b.id || vendorOf(a) === vendorOf(b)))
				extras.push(h('div', { class: 'chip warn' }, icon('alert'), h('span', {}, t('sameVendor'))));
		}

		var assigned = choice && choice.model
			? h('div', { class: 'chip', title: (channel ? channel.name : choice.channel) + ' · ' + choice.model }, h('span', {}, (channel ? channel.name : choice.channel) + ' · ' + choice.model))
			: h('div', { class: 'chip none' }, h('span', {}, t('unassigned') + ' · ' + card.fallback[lang]));

		return h('div', { class: 'card role' + (choice ? '' : ' unset') },
			h('div', { class: 'role-top' },
				h('div', { class: 'role-icon' }, icon(ROLE_ICONS[card.id] || 'users')),
				h('div', { style: 'min-width:0;flex:1' },
					h('div', { class: 'role-title' }, title, h('span', { class: 'badge' }, card.id)),
					h('div', { class: 'role-duty', title: card.duty[lang] }, card.duty[lang]))),
			assigned,
			h('div', { class: 'pickers' }, chSelect, mSelect),
			extras,
			foot);
	}

	// ---------- 运行环境 ----------
	function srcLabel(s) { return t({ flag: 'srcFlag', config: 'srcConfig', env: 'srcEnv', path: 'srcPath', dir: 'srcDir', registry: 'srcRegistry', manual: 'srcManual' }[s] || 'srcManual'); }
	function ago(ms) {
		var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
		if (s < 60)
			return t('justNow');
		if (s < 3600)
			return t('minutesAgo', Math.round(s / 60));
		if (s < 86400)
			return t('hoursAgo', Math.round(s / 3600));
		return t('daysAgo', Math.round(s / 86400));
	}
	function quote(p) { return /\s/.test(p) ? '"' + p + '"' : p; }
	async function copy(text) {
		try {
			await navigator.clipboard.writeText(text);
			toast(t('copied') + ' · ' + text, 'ok');
		}
		catch (e) {
			toast(text, 'ok');
		}
	}
	async function scan(again) {
		env.busy = true;
		env.error = '';
		renderEnv();
		try {
			var r = again ? await api('/api/env/scan', {}) : await api('/api/env');
			env.report = r.env;
		}
		catch (e) {
			env.error = e.message;
		}
		env.busy = false;
		renderEnv();
	}
	async function verify() {
		var path = env.manual.trim().replace(/^"|"$/g, '');
		if (!path)
			return;
		env.verifying = true;
		env.verifyResult = null;
		renderEnv();
		try {
			var r = await api('/api/env/verify', { path: path });
			env.verifyResult = r.candidate;
			if (r.candidate.ok) {
				config.lceda = r.candidate.path;
				if (env.report && !env.report.lceda.some(function (c) { return c.path === r.candidate.path; }))
					env.report.lceda.unshift(r.candidate);
				changed();
			}
		}
		catch (e) {
			env.verifyResult = { ok: false, error: e.message };
		}
		env.verifying = false;
		renderEnv();
	}
	function renderEnv() {
		var box = $('env');
		if (!box)
			return;
		var r = env.report;
		var lc = r ? r.lceda : [];
		var chosen = config.lceda || (lc.find(function (c) { return c.ok; }) || {}).path;
		var chosenInfo = lc.find(function (c) { return c.path === chosen; });
		var headStatus = !r
			? h('span', { class: 'status' }, env.busy ? spinner() : h('span', { class: 'dot' }), env.busy ? t('scanning') : '')
			: chosenInfo && chosenInfo.ok
				? h('span', { class: 'status' }, h('span', { class: 'dot ok' }), t('lcFound', chosenInfo.version || ''))
				: config.lceda
					? h('span', { class: 'status' }, h('span', { class: 'dot warn' }), config.lceda)
					: h('span', { class: 'status' }, h('span', { class: 'dot err' }), t('lcMissing'));

		var radios = [h('label', { class: 'item' },
			h('input', { type: 'radio', class: 'check', name: 'lceda', checked: !config.lceda, onchange: function () { delete config.lceda; renderEnv(); changed(); } }),
			h('div', { class: 'main' }, h('div', { class: 'title' }, t('auto')), h('div', { class: 'sub' }, t('autoSub'))))];
		lc.forEach(function (c) {
			radios.push(h('label', { class: 'item' },
				h('input', { type: 'radio', class: 'check', name: 'lceda', checked: config.lceda === c.path, disabled: !c.ok, onchange: function () { config.lceda = c.path; renderEnv(); changed(); } }),
				h('div', { class: 'main' }, h('div', { class: 'path', title: c.path }, c.path), c.ok ? h('div', { class: 'sub' }, 'JLCEDA Pro ' + (c.version || '')) : h('div', { class: 'msg err' }, c.error || '')),
				h('span', { class: 'badge' + (c.ok ? '' : ' err') }, srcLabel(c.source))));
		});
		if (config.lceda && !lc.some(function (c) { return c.path === config.lceda; })) {
			radios.push(h('label', { class: 'item' },
				h('input', { type: 'radio', class: 'check', name: 'lceda', checked: true }),
				h('div', { class: 'main' }, h('div', { class: 'path' }, config.lceda)),
				h('span', { class: 'badge accent' }, srcLabel('config'))));
		}
		var vr = env.verifyResult;
		var lcCard = h('div', { class: 'card' },
			h('div', { class: 'card-head' }, h('span', { class: 'role-icon', style: 'width:32px;height:32px' }, icon('terminal')),
				h('div', { class: 'main', style: 'min-width:0' }, h('div', { class: 'card-title' }, t('lcTitle')), headStatus),
				h('span', { class: 'spacer' }),
				r ? h('span', { class: 'sub scan-meta' }, t('scannedIn', Math.round((Date.now() - r.scannedAt) / 1000), r.ms)) : null,
				button(env.busy ? t('scanning') : t('rescan'), { busy: env.busy, icon: 'refresh', onclick: function () { scan(true); } })),
			env.error ? h('div', { class: 'card-body' }, fieldMsg(env.error, 'err')) : null,
			h('div', { class: 'list' }, radios),
			h('div', { class: 'manual' },
				h('input', { class: 'input mono', type: 'text', spellcheck: 'false', placeholder: t('manualPath'), value: env.manual, oninput: function (e) { env.manual = e.target.value; }, onkeydown: function (e) { if (e.key === 'Enter') verify(); } }),
				button(env.verifying ? t('verifying') : t('verify'), { busy: env.verifying, onclick: verify }),
				vr ? h('div', { style: 'flex-basis:100%' }, vr.ok ? h('div', { class: 'msg', style: 'color:var(--ok-text)' }, 'JLCEDA Pro ' + (vr.version || '')) : fieldMsg(vr.error || '', 'err')) : null));

		var sessions = r ? r.sessions.filter(function (s) { return s.status !== 'closed'; }) : [];
		var sessCard = h('div', { class: 'card' },
			h('div', { class: 'card-head' }, h('span', { class: 'role-icon', style: 'width:32px;height:32px' }, icon('window')),
				h('div', { class: 'main' }, h('div', { class: 'card-title' }, t('sessTitle')), h('div', { class: 'sub' }, t('sessDesc')))),
			h('div', { class: 'list' }, sessions.length ? sessions.map(function (s) {
				var cmd = 'magpie agent --session ' + s.sessionId;
				return h('div', { class: 'item' },
					h('div', { class: 'main' }, h('div', { class: 'title' }, s.title || (s.path ? s.path.split(/[\\/]/).pop() : s.sessionId)), s.path ? h('div', { class: 'path', title: s.path }, s.path) : null,
						h('div', { class: 'row' }, h('span', { class: 'badge' }, s.origin === 'user' ? t('originUser') : t('originCli')), s.headless ? h('span', { class: 'badge' }, t('headless')) : null, h('span', { class: 'sub mono' }, s.sessionId.slice(0, 8)))),
					button(t('copyCmd'), { cls: 'sm', icon: 'copy', onclick: function () { copy(cmd); } }));
			}) : h('div', { class: 'empty' }, env.busy ? t('scanning') : t('noSessions'))));

		var projects = r ? r.projects : [];
		var projCard = h('div', { class: 'card' },
			h('div', { class: 'card-head' }, h('span', { class: 'role-icon', style: 'width:32px;height:32px' }, icon('folder')),
				h('div', { class: 'main' }, h('div', { class: 'card-title' }, t('projTitle')), h('div', { class: 'sub' }, t('projDesc')))),
			h('div', { class: 'list' }, projects.length ? projects.map(function (p) {
				var cmd = 'magpie agent ' + quote(p.path);
				return h('div', { class: 'item' },
					h('div', { class: 'main' }, h('div', { class: 'row' }, h('span', { class: 'title' }, p.name), p.fromSession ? h('span', { class: 'badge accent' }, t('fromSession')) : null, p.modified ? h('span', { class: 'sub' }, ago(p.modified)) : null),
						h('div', { class: 'path', title: p.path }, p.path)),
					button(t('copyCmd'), { cls: 'sm', icon: 'copy', onclick: function () { copy(cmd); } }));
			}) : h('div', { class: 'empty' }, env.busy ? t('scanning') : t('noProjects'))));

		var prefCard = h('div', { class: 'card' },
			h('div', { class: 'card-head' }, h('div', { class: 'card-title' }, t('prefTitle'))),
			h('div', { class: 'card-body' }, h('div', { class: 'row' }, h('span', { class: 'sub', style: 'min-width:96px' }, t('lang')),
				seg([['zh', '中文'], ['en', 'English']], config.lang || 'zh', function (v) {
					if (v === 'zh')
						delete config.lang;
					else
						config.lang = v;
					lang = v;
					renderAll();
				})),
				h('div', { class: 'row', style: 'margin-top:16px' },
					sw(t('ckptLabel'), config.checkpoints === 'auto', function (on) {
						if (on)
							config.checkpoints = 'auto';
						else
							delete config.checkpoints;
						changed();
					}),
					h('span', { class: 'sub' }, t('ckptHint')))));

		fill(box, blockHead('envTitle', 'envDesc'), lcCard, proxyCard(r), sessCard, projCard, prefCard);
	}

	// ---------- 网络代理 ----------
	function proxyCard(r) {
		var mode = (config.proxy && config.proxy.mode) || 'system';
		var found = r && r.proxy;
		var setMode = function (m) {
			if (m === 'system' && !(config.proxy && config.proxy.url))
				delete config.proxy;
			else
				config.proxy = Object.assign({}, config.proxy || {}, { mode: m });
			if (m === 'manual' && !config.proxy.url)
				config.proxy.url = '';
			renderEnv();
			changed();
		};
		var input = h('input', { class: 'input mono', type: 'text', spellcheck: 'false', placeholder: t('pxPlaceholder'), value: (config.proxy && config.proxy.url) || '',
			onblur: function () { check(); }, onkeydown: function (e) { if (e.key === 'Enter') check(); } });
		async function check() {
			var v = input.value.trim();
			if (!v) {
				px.msg = '';
				return;
			}
			try {
				var res = await api('/api/proxy/check', { url: v });
				config.proxy = { mode: 'manual', url: res.url };
				px.msg = res.url !== v ? t('pxNormalized', res.url) : '';
				px.msgKind = 'hint';
				changed();
			}
			catch (e) {
				px.msg = e.message;
				px.msgKind = 'err';
			}
			renderEnv();
		}
		var use = function (url) {
			config.proxy = { mode: 'manual', url: url };
			px.msg = '';
			renderEnv();
			changed();
		};
		var rows = [];
		if (found && found.system)
			rows.push(foundRow(t('pxFoundSystem'), found.system));
		if (found && found.env)
			rows.push(foundRow(t('pxFoundEnv'), found.env));
		(found ? found.suggestions : []).forEach(function (sg) {
			rows.push(h('div', { class: 'item' },
				h('div', { class: 'main' }, h('div', { class: 'title' }, t('pxFoundPort', sg.client)), h('div', { class: 'path' }, sg.url)),
				button(t('pxUse'), { cls: 'sm', onclick: function () { use(sg.url); } })));
		});
		function foundRow(title, p) {
			var urls = [];
			if (p.https)
				urls.push('https → ' + p.https);
			if (p.http && p.http !== p.https)
				urls.push('http → ' + p.http);
			return h('div', { class: 'item' },
				h('div', { class: 'main' }, h('div', { class: 'title' }, title), h('div', { class: 'path' }, urls.join('  ·  ')),
					p.bypass && p.bypass.length ? h('div', { class: 'sub' }, t('pxBypass', p.bypass.slice(0, 6).join(', ') + (p.bypass.length > 6 ? ' …' : ''))) : null),
				button(t('pxUse'), { cls: 'sm', onclick: function () { use(p.https || p.http); } }));
		}
		var status = mode === 'off'
			? h('span', { class: 'status' }, h('span', { class: 'dot' }), t('pxOffSub'))
			: mode === 'manual'
				? h('span', { class: 'status' }, h('span', { class: config.proxy && config.proxy.url ? 'dot ok' : 'dot warn' }), (config.proxy && config.proxy.url) || t('pxAddr'))
				: h('span', { class: 'status' }, h('span', { class: found && (found.system || found.env) ? 'dot ok' : 'dot' }), t('pxSystemSub'));
		return h('div', { class: 'card' },
			h('div', { class: 'card-head' }, h('span', { class: 'role-icon', style: 'width:32px;height:32px' }, icon('globe')),
				h('div', { class: 'main', style: 'min-width:0' }, h('div', { class: 'card-title' }, t('pxTitle')), status),
				h('span', { class: 'spacer' }),
				button(px.testing ? t('pxTesting') : t('pxTest'), { busy: px.testing, icon: 'globe', onclick: async function () {
					px.testing = true;
					renderEnv();
					try {
						var res = await api('/api/proxy/test', { proxy: config.proxy || null });
						px.result = (res.ok ? t('pxOk', res.latency) : t('pxFail', res.latency) + res.error) + ' · ' + res.route;
						px.ok = res.ok;
					}
					catch (e) {
						px.result = e.message;
						px.ok = false;
					}
					px.testing = false;
					renderEnv();
				} })),
			h('div', { class: 'card-body' },
				h('p', { class: 'sub', style: 'margin:0 0 16px' }, t('pxDesc')),
				seg([['system', t('pxSystem')], ['manual', t('pxManual')], ['off', t('pxOff')]], mode, setMode),
				mode === 'manual' ? h('div', { class: 'field', style: 'margin-top:16px' }, h('span', { class: 'label' }, t('pxAddr')), input, px.msg ? fieldMsg(px.msg, px.msgKind) : fieldMsg(t('pxLocal'), 'hint')) : null,
				px.result ? h('div', { class: 'result ' + (px.ok ? 'ok' : 'err'), style: 'margin-top:16px' }, px.result) : null),
			h('div', { class: 'list' }, rows.length ? rows : h('div', { class: 'empty' }, env.busy ? t('scanning') : t('pxNone'))));
	}

	// ---------- 记忆与规范 ----------
	var mem = { limit: 8000, team: '', projects: [], current: '', selected: '', pristine: '' };
	function memoryBody() {
		return { team: mem.team, projects: mem.projects.map(function (p) { return { key: p.key, memory: p.memory }; }) };
	}
	function memoryDirty() { return !!mem.pristine && JSON.stringify(memoryBody()) !== mem.pristine; }
	function memoryOver() { return mem.team.length > mem.limit || mem.projects.some(function (p) { return p.memory.length > mem.limit; }); }
	function adoptMemory(m) {
		mem.limit = m.limit || 8000;
		mem.team = m.team || '';
		mem.projects = m.projects || [];
		mem.current = m.current || '';
		if (!mem.projects.some(function (p) { return p.key === mem.selected; }))
			mem.selected = mem.current || (mem.projects[0] && mem.projects[0].key) || '';
		mem.pristine = JSON.stringify(memoryBody());
	}
	function counter(text) {
		var over = text.length > mem.limit;
		return h('span', { class: 'sub', style: over ? 'color:var(--err-text);font-weight:600' : '' }, text.length + ' / ' + mem.limit + (over ? ' · ' + t('memOver', mem.limit) : ''));
	}
	function editor(value, placeholder, oninput) {
		var count = h('span', {});
		fill(count, counter(value));
		var area = h('textarea', { class: 'input', rows: 10, spellcheck: 'false', placeholder: placeholder, style: 'height:auto;min-height:180px;padding:8px;resize:vertical;line-height:1.6;font-family:inherit', oninput: function (e) {
			oninput(e.target.value);
			fill(count, counter(e.target.value));
			changed();
		} });
		area.value = value;
		return { area: area, count: count };
	}
	function renderMemory() {
		var box = $('memory');
		if (!box)
			return;
		var team = editor(mem.team, t('memTeamHint'), function (v) { mem.team = v; });
		var teamCard = h('div', { class: 'card' },
			h('div', { class: 'card-head' }, h('span', { class: 'role-icon', style: 'width:32px;height:32px' }, icon('users')),
				h('div', { class: 'main', style: 'min-width:0' }, h('div', { class: 'card-title' }, t('memTeam')), h('div', { class: 'sub mono' }, '~/.magpie/rules.md')),
				h('span', { class: 'spacer' }), team.count),
			h('div', { class: 'card-body' }, team.area));
		var project = mem.projects.find(function (p) { return p.key === mem.selected; });
		var projectCard;
		if (!project) {
			projectCard = h('div', { class: 'card' }, h('div', { class: 'empty' }, t('memNoProject')));
		}
		else {
			var pe = editor(project.memory, t('memProjectHint'), function (v) { project.memory = v; });
			var picker = h('select', { 'class': 'select', 'aria-label': t('memProject'), 'style': 'width:auto;max-width:100%', 'onchange': function (e) {
				mem.selected = e.target.value;
				renderMemory();
			} }, mem.projects.map(function (p) { return h('option', { value: p.key, selected: p.key === mem.selected }, p.name + (p.key === mem.current ? t('memCurrent') : '')); }));
			projectCard = h('div', { class: 'card' },
				h('div', { class: 'card-head' }, h('span', { class: 'role-icon', style: 'width:32px;height:32px' }, icon('book')),
					h('div', { class: 'main', style: 'min-width:0' }, h('div', { class: 'card-title' }, t('memProject')), h('div', { class: 'sub mono', title: project.path }, project.path)),
					h('span', { class: 'spacer' }), pe.count),
				h('div', { class: 'card-body' },
					h('div', { class: 'row', style: 'margin-bottom:12px' }, picker),
					pe.area,
					project.shared ? h('div', { style: 'margin-top:16px' },
						h('div', { class: 'label', style: 'font-size:12px;font-weight:500;color:var(--text-2)' }, t('memShared')),
						h('div', { class: 'msg hint', style: 'margin:4px 0 8px' }, t('memSharedHint')),
						h('pre', { class: 'mono', style: 'margin:0;padding:8px 12px;border:1px solid var(--border);border-radius:8px;background:var(--surface-2);white-space:pre-wrap;max-height:200px;overflow:auto' }, project.shared)) : null));
		}
		fill(box, blockHead('memTitle', 'memDesc'), teamCard, projectCard);
	}

	// ---------- 我的料 ----------
	var ps = { keyword: '', busy: false, results: null, error: '', source: '', hasStock: false };
	async function searchParts() {
		var keyword = ps.keyword.trim();
		if (!keyword || ps.busy)
			return;
		ps.busy = true;
		ps.error = '';
		renderParts();
		try {
			var r = await api('/api/parts/search', { keyword: keyword, proxy: config.proxy || null });
			ps.results = r.parts || [];
			ps.source = r.source || '';
			ps.hasStock = !!r.hasStock;
		}
		catch (e) {
			ps.results = null;
			ps.error = e.message;
		}
		ps.busy = false;
		renderParts();
	}
	function mine(lcsc) { return config.parts.items.find(function (p) { return p.lcsc === lcsc; }); }
	function addPart(p) {
		if (mine(p.lcsc))
			return;
		var item = { lcsc: p.lcsc };
		if (p.mpn)
			item.mpn = p.mpn;
		if (p.package)
			item.package = p.package;
		config.parts.items.push(item);
		renderParts();
		changed();
	}
	function partLine(p) {
		var cls = { basic: t('clsBasic'), preferred: t('clsPreferred'), extended: t('clsExtended') }[p.partClass] || '';
		var stock = p.stock === undefined || p.stock === null ? '' : p.stock > 0 ? t('partsStockN', p.stock) : t('partsStockOut');
		return [
			h('span', { class: 'id mono' }, p.lcsc),
			p.mpn ? h('span', { class: 'nm', style: 'font-weight:500' }, p.mpn) : null,
			p.manufacturer ? h('span', { class: 'sub' }, p.manufacturer) : null,
			p.package ? h('span', { class: 'badge' }, p.package) : null,
			cls ? h('span', { class: 'badge' + (p.partClass === 'basic' ? ' accent' : '') }, cls) : null,
			stock ? h('span', { class: 'badge ' + (p.stock > 0 ? 'ok' : 'err') }, stock) : null,
		];
	}
	function renderParts() {
		var box = $('parts');
		if (!box)
			return;
		var input = h('input', { class: 'input', type: 'search', placeholder: t('partsSearchHint'), value: ps.keyword, oninput: function (e) { ps.keyword = e.target.value; }, onkeydown: function (e) {
			if (e.key === 'Enter')
				searchParts();
		} });
		var results = null;
		if (ps.error) {
			results = h('div', { class: 'result err', style: 'margin-top:12px' }, ps.error);
		}
		else if (ps.results) {
			results = h('div', { style: 'margin-top:12px' },
				h('div', { class: 'models' }, ps.results.length
					? ps.results.map(function (p) {
						var have = !!mine(p.lcsc);
						return h('div', { class: 'model-row' }, partLine(p), h('span', { class: 'spacer' }),
							button(have ? t('partsAdded') : t('partsAdd'), { cls: 'sm' + (have ? ' ghost' : ''), icon: have ? 'check' : 'plus', disabled: have, onclick: function () { addPart(p); } }));
					})
					: h('div', { class: 'empty' }, t('partsNoResult'))),
				ps.source ? h('div', { class: 'msg hint', style: 'margin-top:6px' }, t(ps.hasStock ? 'partsSourceStock' : 'partsSourceRef', ps.source)) : null);
		}
		var searchCard = h('div', { class: 'card' },
			h('div', { class: 'card-body' },
				h('div', { class: 'toolbar' },
					h('div', { class: 'search', style: 'flex:1 1 260px' }, icon('search'), input),
					button(ps.busy ? t('partsSearching') : t('partsSearch'), { cls: 'primary', busy: ps.busy, icon: 'search', onclick: searchParts })),
				results));
		var items = config.parts.items;
		var list = h('div', { class: 'models' }, items.length
			? items.map(function (p) {
				return h('div', { class: 'model-row', style: 'flex-wrap:wrap;row-gap:6px' }, partLine(p), h('span', { class: 'spacer' }),
					h('input', { 'class': 'input', 'type': 'number', 'min': '0', 'step': '1', 'placeholder': t('partsQty'), 'aria-label': t('partsQty'), 'value': p.qty === undefined ? '' : String(p.qty), 'style': 'width:80px', 'oninput': function (e) {
						var v = e.target.value.trim();
						if (v === '')
							delete p.qty;
						else if (/^\d+$/.test(v))
							p.qty = Number(v);
						changed();
					} }),
					h('input', { 'class': 'input', 'type': 'text', 'placeholder': t('partsNote'), 'aria-label': t('partsNote'), 'value': p.note || '', 'maxlength': '200', 'style': 'flex:1 1 160px;width:auto;min-width:120px', 'oninput': function (e) {
						if (e.target.value.trim())
							p.note = e.target.value;
						else
							delete p.note;
						changed();
					} }),
					button('', { cls: 'ghost sm', icon: 'trash', title: t('partsRemove'), aria: t('partsRemove'), onclick: function () {
						config.parts.items = config.parts.items.filter(function (x) { return x !== p; });
						renderParts();
						changed();
					} }));
			})
			: h('div', { class: 'empty' }, t('partsEmpty')));
		var mineCard = h('div', { class: 'card' },
			h('div', { class: 'card-head' }, h('span', { class: 'role-icon', style: 'width:32px;height:32px' }, icon('box')),
				h('div', { class: 'main' }, h('div', { class: 'card-title' }, t('partsMine')), h('div', { class: 'sub' }, String(items.length)))),
			h('div', { class: 'card-body' }, list));
		var notes = h('textarea', { class: 'input', rows: 5, maxlength: '4000', placeholder: t('partsNotesHint'), style: 'height:auto;min-height:110px;padding:8px;resize:vertical;line-height:1.6;font-family:inherit', oninput: function (e) {
			if (e.target.value.trim())
				config.parts.notes = e.target.value;
			else
				delete config.parts.notes;
			changed();
		} });
		notes.value = config.parts.notes || '';
		var notesCard = h('div', { class: 'card' },
			h('div', { class: 'card-head' }, h('span', { class: 'role-icon', style: 'width:32px;height:32px' }, icon('pen')),
				h('div', { class: 'main' }, h('div', { class: 'card-title' }, t('partsNotes')))),
			h('div', { class: 'card-body' }, notes));
		fill(box, blockHead('partsTitle', 'partsDesc'), searchCard, mineCard, notesCard);
	}

	// ---------- 关于 ----------
	function renderAbout() {
		var cmds = [
			['magpie config', t('cmdConfig')],
			['magpie agent [工程.eprj3]', t('cmdAgent')],
			['magpie agent --effort high', t('cmdFlagEffort')],
			['/config', t('cmdSlashConfig')],
			['/team', t('cmdTeam')],
			['/model [role] <渠道>/<模型>', t('cmdModel')],
			['/effort [role] <level>', t('cmdEffort')],
			['/proxy [off|system|地址]', t('cmdProxy')],
			['magpie agent --proxy localhost:7897', t('cmdFlagProxy')],
		];
		fill($('about'), blockHead('aboutTitle', 'aboutDesc'),
			h('div', { class: 'card' }, h('dl', { class: 'kv' },
				h('dt', {}, t('version')), h('dd', {}, meta.version ? 'jlc-magpie ' + meta.version : '—'),
				h('dt', {}, t('configFile')), h('dd', { class: 'mono' }, meta.path),
				h('dt', {}, t('security')), h('dd', {}, t('securityText')))),
			h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('div', { class: 'card-title' }, t('commands'))),
				h('table', { class: 'cmds' }, h('tbody', {}, cmds.map(function (c) { return h('tr', {}, h('td', {}, h('code', {}, c[0])), h('td', { class: 'sub' }, c[1])); })))));
	}

	// ---------- 启动 ----------
	addEventListener('beforeunload', function (e) {
		if (isDirty()) {
			e.preventDefault();
			e.returnValue = '';
		}
	});
	applyTheme();
	api('/api/config').then(function (r) {
		presets = r.presets;
		roleCards = r.roles;
		meta = { path: r.path, version: r.version || '' };
		adopt(r.config);
		renderAll();
		api('/api/memory').then(function (m) {
			adoptMemory(m);
			renderMemory();
			renderBar();
		}, function () {});
		var target = location.hash && document.getElementById(location.hash.slice(1));
		if (target)
			target.scrollIntoView();
		scan(false);
	}, function (e) {
		renderAll();
		toast(t('loadFailed') + e.message, 'err');
	});
})();
</script>
</body>
</html>
`;
