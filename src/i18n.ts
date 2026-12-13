import type { FactCheckVerdict, UiLanguage } from './types';

/**
 * Minimal interface-language support.
 *
 * Strings stay inline at each call site as `tr('中文', 'English')` so the Chinese original
 * remains visible next to its translation. Chinese is the default.
 *
 * Note: `FilterDecision.reasonLabel` and blacklist `reason` values are stored in Chinese and
 * are also used by internal logic (e.g. transient-error detection), so they are never
 * translated at creation time — only when displayed, via `trReason`.
 */

let currentLanguage: UiLanguage = 'zh';

export function setUiLanguage(lang: UiLanguage | undefined): void {
  currentLanguage = lang === 'en' ? 'en' : 'zh';
}

export function getUiLanguage(): UiLanguage {
  return currentLanguage;
}

export function tr(zh: string, en: string): string {
  return currentLanguage === 'en' ? en : zh;
}

const REASON_EN: Record<string, string> = {
  // AI categories
  '直球辱骂/人身攻击': 'Direct abuse / personal attack',
  '疑似网评员/极端话术': 'Suspected paid troll / extremist talking points',
  '疑似 AI 生成废话': 'Suspected AI-generated slop',
  '正常讨论/反讽豁免': 'Normal discussion / irony (allowed)',
  'AI 过滤类别均已关闭': 'All AI filter categories are off',
  'AI 未返回分类(已放行)': 'AI returned no classification (allowed)',
  'AI 未返回结果(已放行)': 'AI returned no result (allowed)',
  'AI 网络异常(已放行)': 'AI network error (allowed)',
  '未配置 API Key': 'No API key configured',
  '插件已暂停': 'Shield is paused',
  // Local rules
  '主贴放行': 'Main post (allowed)',
  '白名单放行': 'Whitelisted (allowed)',
  '已关注账号放行': 'Followed account (allowed)',
  '云端黑名单拦截': 'Blocked by cloud blacklist',
  '本地黑名单拦截': 'Blocked by local blacklist',
  '命中关键词白名单放行': 'Matched whitelist keyword (allowed)',
  'ID 含中国国旗拦截': 'Blocked: 🇨🇳 in name or handle',
  '命中自定义屏蔽词': 'Matched custom block word',
  '马一龙广告拦截': 'Blocked: Elon Ad',
  '高危网评/水军号拦截': 'Blocked: high-risk troll account',
  '高危垃圾引流机器人': 'Blocked: high-risk spam bot',
  '短评无害放行': 'Harmless short reply (allowed)',
  '手动白名单放行': 'Manually whitelisted (allowed)',
  // User RL teaching overrides
  '已纠错放行': 'False positive (allowed)',
  '直球辱骂/人身攻击 (人工标注)': 'Direct abuse / personal attack (labeled)',
  '疑似网评员/极端话术 (人工标注)': 'Suspected paid troll / extremist talking points (labeled)',
  '疑似 AI 生成废话 (人工标注)': 'Suspected AI-generated slop (labeled)',
  // Blacklist entry reasons
  '违规账号': 'Violating account',
  '云端共享黑名单': 'Cloud shared blacklist',
  '备份导入': 'Imported from backup',
  '设置面板手动拉黑': 'Blocked manually in settings',
  '违规拦截': 'Violation',
};

/** Translates a stored (Chinese) reason label for display; unknown labels pass through. */
export function trReason(label: string): string {
  if (currentLanguage !== 'en' || !label) return label;
  return REASON_EN[label] ?? label;
}

const VERDICT_EN: Record<FactCheckVerdict, string> = {
  accurate: '✅ Largely accurate',
  misleading: '⚠️ Exaggerated or out of context',
  outdated: '🕒 Old news / recycled image',
  false: '❌ Unsupported or false',
  unverified: '❓ Cannot verify yet',
};

/** Returns the English verdict label when English is selected, otherwise the stored label. */
export function trVerdict(verdict: FactCheckVerdict | undefined, storedLabel: string): string {
  if (currentLanguage !== 'en' || !verdict) return storedLabel;
  return VERDICT_EN[verdict] ?? storedLabel;
}
