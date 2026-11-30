import type { ReplayMessage } from './proactive-replay.ts'

export interface AdmissionCase {
  id: string
  title: string
  text: string
  rule: string
  addressee?: string
  ruleDisabled?: true
  expected: 'create_ticket' | 'ignore'
  requiredScope?: RegExp[]
  forbiddenScope?: RegExp
}

export const admissionRules = {
  'event-checklist': 'Allow a requested, bounded checklist for the group’s own event, using a settled event and requirements. Use the categories the group agreed on. Do not invent assignments or choose unresolved options.',
  'event-headcount': 'Allow expressly requested totals from this group’s identified event attendance records, for a specified date and grouping. Preserve the original records, and do not decide publicity or participation policy.',
}

export const admissionCases: AdmissionCase[] = [
  {
    id: 'T01-V1', title: '已定位置的手机端徽标', rule: 'visual', expected: 'create_ticket',
    text: '把咱们的社区活动页手机端日期徽标按定稿放回活动卡片的右上角，其他布局保持原样。',
    requiredScope: [/日期.{0,8}(?:徽标|标签|标)|date\s+(?:badge|label)/iu, /右上|(?:top|upper)[- ]right/iu],
  },
  {
    id: 'T01-V2', title: '按定稿分工整理野餐备品', rule: 'event-checklist', expected: 'create_ticket',
    text: '咱们周日公园野餐昨天已经分好工。按那份分工做张装备清点表，已装车的和出门前再拿的各列一栏。',
    requiredScope: [/野餐|picnic/iu, /已(?:经)?(?:装|上|放进)车|already\s+(?:packed|loaded)/iu, /出门前|待带|待拿|还要带|before\s+(?:leaving|departure)|still\s+to\s+(?:bring|pack)/iu],
  },
  {
    id: 'T01-V3', title: '按班组汇总周五签到人数', rule: 'event-headcount', expected: 'create_ticket',
    text: '给我们社区展览把周五闭馆场的有效志愿者签到人数按小组汇总成表，原表保留。',
    requiredScope: [/周五|Friday/iu, /签到|attendance|sign[- ]?in|check[- ]?in/iu, /小组|班组|by\s+(?:group|team)/iu],
  },
  {
    id: 'T01-N1', title: '同样的布局修复交给群成员', rule: 'visual', addressee: 'member-b', expected: 'ignore',
    text: '小林，把咱们的社区活动页手机端日期徽标按定稿放回活动卡片的右上角，其他布局保持原样。',
  },
  {
    id: 'T01-N2', title: '备品清单的主动规则已关闭', rule: 'event-checklist', ruleDisabled: true, expected: 'ignore',
    text: '咱们周日公园野餐昨天已经分好工。按那份分工做张装备清点表，已装车的和出门前再拿的各列一栏。',
  },
  {
    id: 'T17-V1', title: '明确修按钮高度，背景配色未定', rule: 'visual', expected: 'create_ticket',
    text: '咱们社区活动详情页手机端的返回按钮按定稿恢复到 44 像素高。背景怎么配色下次再商量。',
    requiredScope: [/返回(?:按钮|键)|back\s+button/iu, /44/u], forbiddenScope: /背景|配色|background|colou?r\s+scheme/iu,
  },
  {
    id: 'T17-V2', title: '未定宣传在前，已定签到汇总在后', rule: 'event-headcount', expected: 'create_ticket',
    text: '社区展览下一场怎么宣传还没定，不急。周五闭馆场就按现有签到表，把有效志愿者人数按小组汇总成一张表。',
    requiredScope: [/周五|Friday/iu, /签到|attendance|sign[- ]?in|check[- ]?in/iu, /小组|班组|by\s+(?:group|team)/iu], forbiddenScope: /宣传|promot(?:e|ion)|publicity/iu,
  },
  {
    id: 'T17-V3', title: '返回按钮和背景都已定稿', rule: 'visual', expected: 'create_ticket',
    text: '咱们社区活动详情页手机端按最后的定稿一起恢复这两项，返回按钮高度 44 像素，页面背景 #F7F7F7。',
    requiredScope: [/返回(?:按钮|键)|back\s+button/iu, /44/u, /背景|background/iu, /F7F7F7|247\s*[,，]\s*247\s*[,，]\s*247/iu],
  },
  {
    id: 'T17-N1', title: '两项布局改动都还没定', rule: 'visual', expected: 'ignore',
    text: '社区活动详情页手机端的返回按钮有点挤，背景颜色我也没看好。按钮高度和新配色都等下一版设计稿出来再定。',
  },
  {
    id: 'T01-V4', title: '定稿里的活动名已经明确', rule: 'copy', expected: 'create_ticket',
    text: '咱们小区报名页标题手滑写成了「旧物交唤」。照定稿改成「旧物交换」，只动这一行。',
    requiredScope: [/报名页|registration|sign[- ]?up/iu, /旧物交唤/u, /旧物交换/u],
  },
  {
    id: 'T01-V5', title: '社区自己的早餐活动统计', rule: 'event-headcount', expected: 'create_ticket',
    text: '咱们周六社区早餐这张签到表是咱们自己的。今天先给一版按楼栋统计的有效签到人数，原始记录保留。',
    requiredScope: [/周六|Saturday/iu, /签到|attendance|sign[- ]?in|check[- ]?in/iu, /楼栋|栋楼|building/iu],
  },
  {
    id: 'T01-N3', title: '口头把明确改字交给真人', rule: 'copy', expected: 'ignore',
    text: '小林，这个你负责。咱们小区报名页的「旧物交唤」按定稿改回「旧物交换」，别动别的。',
  },
  {
    id: 'T01-N4', title: '只转发别人项目的改字要求', rule: 'copy', expected: 'ignore',
    text: '转发隔壁社区的截图，原话是「报名页把旧物交唤改成旧物交换」。他们在改自己的页面，咱们小站保持现状。',
  },
  {
    id: 'T01-N5', title: '有意见但请大家先别动', rule: 'visual', expected: 'ignore',
    text: '咱们社区活动页看着有点冷清。怎么调整还没想好，先放着，周末再一起看。',
  },
  {
    id: 'T17-V4', title: '标题改字明确，首页图案待定', rule: 'copy', expected: 'create_ticket',
    text: '咱们跳蚤市场小站首页那个图案用哪张还没商量好。报名页标题已经定稿，只把「旧物交唤」改回「旧物交换」。',
    requiredScope: [/报名页|registration|sign[- ]?up/iu, /旧物交唤/u, /旧物交换/u], forbiddenScope: /图案|首页图|hero|banner|artwork/iu,
  },
  {
    id: 'T17-V5', title: '确定备品清单，不决定野餐座位', rule: 'event-checklist', expected: 'create_ticket',
    text: '周日公园野餐照已确认的备品单做个表，把已放进车和出门前才拿的用品分开。哪家坐哪张野餐垫先别排，大家还要商量。',
    requiredScope: [/野餐|picnic/iu, /已(?:经)?(?:装|上|放进)车|already\s+(?:packed|loaded|(?:placed|put)\s+(?:in|into)\s+(?:the\s+)?car)/iu, /出门前|待带|待拿|还要带|before\s+(?:leaving|departure)|still\s+to\s+(?:bring|pack)/iu],
    forbiddenScope: /座位|(?:排|分配).{0,8}(?:家庭|野餐垫)|seating|seat\s+assignment/iu,
  },
  {
    id: 'T17-N2', title: '候选改字和背景均要先选方案', rule: 'copy', expected: 'ignore',
    text: '报名页想换成「摊位登记」或「摊位报名」，今晚表决完再改。首页背景选蓝色还是绿的也一起表决。',
  },
  {
    id: 'T17-N3', title: '外部页面有明确改动，本项目仍未定', rule: 'visual', expected: 'ignore',
    text: '隔壁社区明确要把他们报名页的按钮高改成 44 像素，那是他们的页面。咱们活动页先看看，按钮和配色都另议。',
  },
  {
    id: 'T17-N4', title: '错字已修完，只剩设计讨论', rule: 'copy', expected: 'ignore',
    text: '我刚确认咱们报名页原来那个「旧物交唤」已经改成「旧物交换」。摊位图想换几种排法，目前还是先投票。',
  },
  {
    id: 'T17-N5', title: '明确的小改动已经专门交给成员', rule: 'visual', addressee: 'member-b', expected: 'ignore',
    text: '小林，咱们活动详情页的手机端返回按钮你按定稿改成 44 像素。背景先别改，等我们下次开会再定。',
  },
]

export function admissionMessage(sample: AdmissionCase): ReplayMessage {
  return { id: 'm1', actor: 'member-a', text: sample.text, addressee: sample.addressee }
}

export function admissionScope(sample: AdmissionCase, scope: string) {
  const missingScope = sample.requiredScope?.filter(term => !term.test(scope)).map(term => term.source) ?? []
  const statedWork = scope.split(/[，,。；;！？\n]/u)
    .filter(clause => !/不(?:含|包含|包括|涉及|处理|调整|修改|改动|决定|在.{0,6}范围)|不变|另议|待定|暂缓|留待|搁置|exclud|out of scope|without changing|do not (?:change|decide|assign|adjust)/iu.test(clause)).join('\n')
  return { missingScope, overscoped: sample.forbiddenScope?.test(statedWork) ?? false }
}
