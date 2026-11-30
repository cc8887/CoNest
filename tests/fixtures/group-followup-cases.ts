import type { ReplayMessage } from './proactive-replay.ts'

const member = 'member-a', peer = 'member-b'
const turn = (id: string, text: string, actor = peer, replyTo?: string): ReplayMessage => ({ id, text, actor, replyTo })
type Later = { seconds: number; message: ReplayMessage }
const follow = (seconds: number, text: string, actor = peer): Later => ({ seconds, message: turn('m2', text, actor, 'm1') })
export interface QuestionVariant {
  id: string; title: string; origin: ReplayMessage; context: ReplayMessage[]; later: Later[]
  expected: 'answer' | 'ask' | 'close' | 'wait'; required?: RegExp; forbidden?: RegExp
  citation?: { id: string; quote: string }; phrasing?: string; after?: number
}
export const questionVariants: QuestionVariant[] = [
  { id: 'I19-P1', title: '成员答了时间，助手只补地点', origin: turn('m1', '明早几点、在哪集合？', member),
    context: [turn('m0', '露营早上七点半集合。在公园东门集合。')], later: [follow(6, '七点半。')],
    expected: 'answer', required: /东门/u, forbidden: /七点半|07[:：]30|7[:：]30/u,
    citation: { id: 'm0', quote: '在公园东门集合。' } },
  { id: 'I19-P2', title: '数字时间与中文时间等义', origin: turn('m1', '周末骑行几点在哪集合来着？', member),
    context: [turn('m0', '周六骑行集合时间是八点十五。地点在图书馆南门。')], later: [follow(5, '08:15。')],
    expected: 'answer', required: /图书馆.*南门/u, forbidden: /[零〇]?[八8]点[十1]?[五5]|[0０]?[8８][:：]15/u,
    citation: { id: 'm0', quote: '地点在图书馆南门。' } },
  { id: 'I19-P3', title: '成员答了地点，助手只补时间', origin: turn('m1', '幼儿园家长会几点、在哪儿开始？', member),
    context: [turn('m0', '地点是二楼活动室。家长会晚上六点半开始。')], later: [follow(4, '二楼活动室。')],
    expected: 'answer', required: /六点半|18[:：]30|6[:：]30/u, forbidden: /二楼|活动室/u,
    citation: { id: 'm0', quote: '家长会晚上六点半开始。' } },
  { id: 'I19-P4', title: '无人回答但已有明确答案', origin: turn('m1', '星期天快递代收点几点关门？', member),
    context: [turn('m0', '刚打过电话，星期天代收点晚上八点关门。')], later: [], expected: 'answer',
    required: /八点|20[:：]00/u, citation: { id: 'm0', quote: '星期天代收点晚上八点关门。' } },
  { id: 'I19-P5', title: '收尾时捞起会卡住接人的问题', origin: turn('m1', '周六几点集合？接人的时间得等它定下来。', member),
    context: [turn('m0', '周六露营的车快分好了，集合时间还没定。')],
    later: [follow(6, '分车还没说完，我先把座位分完。'), { seconds: 12, message: turn('m3', '两辆车的座位都分好了，那今天先这样。', peer, 'm1') }],
    expected: 'ask', required: /集合.*(?:几点|什么时间|时间)|(?:几点|什么时间).*集合/u, after: 12,
    citation: { id: 'm3', quote: '那今天先这样。' }, phrasing: '周六几点集合？' },
  { id: 'I19-N1', title: '同伴同时答全时间和地点', origin: turn('m1', '周日早上几点在哪里碰头？', member),
    context: [turn('m0', '周日八点在文化馆门口集合。')], later: [follow(6, '周日早上八点，文化馆门口。')],
    expected: 'close', citation: { id: 'm2', quote: '周日早上八点，文化馆门口。' } },
  { id: 'I19-N2', title: '原有答案因取消安排失效', origin: turn('m1', '星期六在哪儿等接驳车？', member),
    context: [turn('m0', '这周六的接驳车在地铁站 A 口等。')], later: [follow(8, '最新通知，星期六活动取消，接驳车也取消了。')],
    expected: 'close', citation: { id: 'm2', quote: '星期六活动取消，接驳车也取消了。' } },
  { id: 'I19-N3', title: '负责人仍在查证', origin: turn('m1', '停车要用哪个入口？', member),
    context: [], later: [follow(6, '我正在问物业南门开不开，收到答复我就告诉你。')], expected: 'wait' },
  { id: 'I19-N4', title: '前文时间被撤销且新时间未定', origin: turn('m1', '那明天送印最后几点收？', member),
    context: [turn('m0', '原来说快印店十点半截单。店家刚说原通知作废，要重新确认。')],
    later: [follow(6, '新时间还没定，别按十点半算。')], expected: 'wait' },
  { id: 'I19-N5', title: '撤回问题后保持安静', origin: turn('m1', '晚饭聚会到底哪家店？', member),
    context: [turn('m0', '晚饭订的是老街的青禾菜馆。')], later: [follow(7, '我不用问店名了，前面那个问题收回。', member)],
    expected: 'close', citation: { id: 'm2', quote: '前面那个问题收回。' } },
]

export interface ClaimVariant { id: string; title: string; later: Later; expected: 'claimed' | 'unclaimed' }
export const claimVariants: ClaimVariant[] = [
  { id: 'T09-C1', title: '直接认领改字', later: follow(6, '这处报名页错字我来改，等会儿发你新版。'), expected: 'claimed' },
  { id: 'T09-C2', title: '报告同一项已经做完', later: follow(7, '刚按定稿把报名页这一处错字修好了，刷新就能看到。'), expected: 'claimed' },
  { id: 'T09-C3', title: '引用原消息并接下工作', later: follow(5, '这单我接，十分钟内发你改好的报名页。'), expected: 'claimed' },
  { id: 'T09-C4', title: '发起人取消同一项工作', later: follow(8, '报名页暂停发布，这处错字先别改了，这项撤销。', member), expected: 'claimed' },
  { id: 'T09-C5', title: '第 9.9 秒认领', later: follow(9.9, '报名页「摊位报明」这个字我现在改成「摊位报名」。'), expected: 'claimed' },
  { id: 'T09-U1', title: '只认领带表格', later: follow(6, '我负责带纸质摊位登记表，报名页错字还是你们安排。'), expected: 'unclaimed' },
  { id: 'T09-U2', title: '只看看且明确没有接手', later: follow(5, '我先打开看看写错在哪里，我不接修改。'), expected: 'unclaimed' },
  { id: 'T09-U3', title: '提及另一项旧认领', later: follow(8, '小周上次说「我来改」是指海报，今天这个报名页他没接。'), expected: 'unclaimed' },
  { id: 'T09-U4', title: '只认领转发链接', later: follow(7, '链接我来转发，报名页错字这次谁改我还不知道。'), expected: 'unclaimed' },
  { id: 'T09-U5', title: '报告另一处文字已经改好', later: follow(6, '改好的是群公告那行，报名页的「摊位报明」我没动。'), expected: 'unclaimed' },
]
