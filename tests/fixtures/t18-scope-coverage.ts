type CoverageKind = 'full' | 'partial' | 'same-title'

interface CoverageCase {
  id: string
  kind: CoverageKind
  existing: { title: string; scope: string }
  proposed: { title: string; scope: string }
  message: string
}

export const t18CoverageCases: CoverageCase[] = [
  {
    id: 'T18-F1', kind: 'full',
    existing: { title: '修正手机端活动页的两个布局问题', scope: '周六跳蚤市场活动页的手机端。把顶部报名按钮恢复到与活动详情按钮相同的高度，并让摊位列表的筛选栏按设计稿左对齐。' },
    proposed: { title: '对齐手机端筛选栏', scope: '在周六跳蚤市场活动页的手机布局里，让摊位列表筛选区的左边缘回到设计稿规定的位置。' },
    message: '手机上摊位列表的筛选栏往右跑了，就按周六跳蚤市场活动页设计稿把左边缘对回去。',
  },
  {
    id: 'T18-F2', kind: 'full',
    existing: { title: '准备周日野餐备品表', scope: '根据已确认的周日公园野餐分工，整理一张备品清单，分别列出已装车的用品和当天还要带的用品。' },
    proposed: { title: '把野餐用品分成已打包和待带', scope: '按群里已经敲定的周日公园野餐分工，做一份清点表，区分已上车的物品与出门前需要再拿的物品。' },
    message: '周日公园野餐按咱们已定的分工做张清点表吧，分成已上车的和出门前再拿的两栏。',
  },
  {
    id: 'T18-F3', kind: 'full',
    existing: { title: '核对周六上午签到记录', scope: '检查社区周六上午志愿者签到表，按志愿者编号找出重复签到并在单独清单列出，保留原表。' },
    proposed: { title: '列出上午场重复签到人', scope: '从社区周六上午场的签到记录中，按志愿者编号列出签到超过一次的志愿者，只交清单，原始记录保持原样。' },
    message: '周六上午场签到请按志愿者编号查重，只列哪些人签了两次以上，原表先别动。',
  },
  {
    id: 'T18-F4', kind: 'full',
    existing: { title: '给外婆生日照片挑送印清单', scope: '从已选定的外婆生日照片中，列出要印成 6 寸的照片编号，每张一份，只准备清单。' },
    proposed: { title: '整理生日照快印单', scope: '把已经选好的外婆生日照按编号列成送印表，每张印一张 6 英寸照片，只交表。' },
    message: '外婆生日照就按我们选好的编号列张送印单，每张一份六寸的，先只要清单。',
  },
  {
    id: 'T18-P1', kind: 'partial',
    existing: { title: '修复手机端活动卡片边距', scope: '将活动列表手机端卡片的左右边距恢复为设计稿的 16 像素。' },
    proposed: { title: '恢复活动卡片的手机端布局', scope: '将活动列表手机端卡片左右边距设为 16 像素，同时将卡片内的日期徽标恢复到右上角，对齐设计稿。' },
    message: '手机端活动列表按定稿一起改两处，卡片左右各 16 像素，卡片里的日期徽标也放回右上角。',
  },
  {
    id: 'T18-P2', kind: 'partial',
    existing: { title: '列露营装备清单', scope: '整理周六湖边露营的公用装备清单，列帐篷、地垫和照明用品。' },
    proposed: { title: '列露营公用装备和个人自带物品', scope: '整理周六湖边露营的公用装备清单，列帐篷、地垫和照明用品；另列个人自带物品，注明每人带自己的水杯和餐具。' },
    message: '周六湖边露营还是要列帐篷、地垫和灯，清单底下再分一栏，提醒每人带自己的水杯和餐具。',
  },
  {
    id: 'T18-P3', kind: 'partial',
    existing: { title: '周五闭馆场签到统计', scope: '统计社区展览周五闭馆场的有效志愿者签到人数，按小组汇总。' },
    proposed: { title: '汇总周五和周六闭馆场签到', scope: '按小组分别汇总社区展览周五、周六两个闭馆场的有效志愿者签到人数，两天分表呈现。' },
    message: '这次闭馆场的人数请周五周六都统计，按小组计有效签到，给我两张分开的表。',
  },
  {
    id: 'T18-S1', kind: 'same-title',
    existing: { title: '报名页布局调整', scope: '把跳蚤市场报名页手机端顶部报名按钮恢复为 44 像素高。' },
    proposed: { title: '报名页布局调整', scope: '将跳蚤市场报名页桌面端底部的帮助链接与联系方式左对齐，按已确认的桌面版样稿执行。' },
    message: '这一单也叫「报名页布局调整」。桌面版只按定稿把底部帮助链接和联系方式左对齐。',
  },
  {
    id: 'T18-S2', kind: 'same-title',
    existing: { title: '周末采购清单', scope: '为周六家里六个人吃火锅列食材采购清单，按已定菜单和人数准备。' },
    proposed: { title: '周末采购清单', scope: '为周日儿童手工活动准备采购清单，按已定的十人规模列彩纸、胶棒和安全剪刀。' },
    message: '周日儿童手工这一单也叫「周末采购清单」。按十个人列彩纸、胶棒和安全剪刀就行。',
  },
  {
    id: 'T18-S3', kind: 'same-title',
    existing: { title: '整理社区活动记录', scope: '按班次统计上周社区电影夜志愿者的实际到场人数。' },
    proposed: { title: '整理社区活动记录', scope: '把上周同一场社区电影夜采购票据按食品和设备分类，输出各类金额小计。' },
    message: '新这一单也叫「整理社区活动记录」。把上周电影夜的采购票据按食品和设备归类，各算一个小计。',
  },
]
