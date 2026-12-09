/**
 * Self-use Chinese UI dictionary (2026-12-09). 50 framework strings only.
 *
 * Deliberately curated, not machine-generated: entries come from the app's
 * own rendered labels. Teaching content, questions, model output and user
 * data are NEVER listed here — the patch matches whole strings exactly, so
 * nothing outside this map can be translated.
 *
 * Adding an entry is the whole workflow when upstream adds a new label:
 * see the English text on screen, add one line here.
 */
export const ZH_MAP: Readonly<Record<string, string>> = {
	// Global navigation and chrome
	"Settings": "设置",
	"Sessions": "会话",
	"Teaching": "教学",
	"Practice": "练习",
	"General": "常规",
	"Providers": "服务商",
	"Agent": "代理",
	"Appearance": "外观",
	"Graph": "知识图谱",
	"Keyboard": "快捷键",
	"Core plugins": "核心插件",
	"Community plugins": "社区插件",
	"Stored on this device": "存储在本设备",

	// Common actions
	"Cancel": "取消",
	"Close": "关闭",
	"Continue": "继续",
	"Retry": "重试",
	"Dismiss": "忽略",
	"Dismiss question": "关闭问题",
	"Check again": "重新检查",
	"Disconnect": "断开连接",
	"Uninstall": "卸载",
	"Sign in again": "重新登录",
	"Submit answer": "提交答案",
	"Show folders": "显示文件夹",
	"View default": "查看默认值",

	// Settings rows and status
	"Theme": "主题",
	"Typography": "排版",
	"Code ligatures": "代码连字",
	"Session names in serif": "会话名使用衬线体",
	"Compact session list": "紧凑会话列表",
	"Start expanded": "默认展开",
	"Sources": "资料来源",
	"Source": "资料来源",
	"Status": "状态",
	"Steps": "步骤",
	"Targets": "目标",
	"Uncovered": "未覆盖",
	"Unpriced turns": "未计价轮次",
	"Custom endpoint": "自定义端点",
	"Transcription server": "转录服务",
	"Subscriptions": "订阅",
	"WorkBuddy CLI": "WorkBuddy CLI",
	"Stopped": "已停止",

	// Question / problem chrome (labels only, never the content)
	"Problem": "题目",
	"Question unavailable": "问题暂不可用",
	"Problem unavailable": "题目暂不可用",
	"Side question": "追问",
	"Your thinking": "你的思考",
	"The plan": "计划",
	"Task details": "任务详情",
	"You": "你",

	// Model and account chrome
	"Not found": "未找到",
	"Version could not be checked": "无法检查版本",
	"Session stats": "会话统计",
	"Cache hit rate": "缓存命中率",
	"Total cost": "总费用",
	"Usage": "用量",
	"Context (last call)": "上下文（上次调用）",
	"Turns": "轮次",
};

export function translateUiText(text: string): string | null {
	return ZH_MAP[text.trim()] ?? null;
}
