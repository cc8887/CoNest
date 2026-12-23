# 演示素材来源

程序与第三方演示素材分别授权。以下两段公开实拍来自 Wikimedia Commons，均按 [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) 使用。版权归原作者，作者未参与本项目或为其背书。

| 原片及署名 | 用于测试的部分 |
| --- | --- |
| Gastronomic，[How to cut a carrot](https://commons.wikimedia.org/wiki/File:How_to_cut_a_carrot.webm) | 65 至 83 秒，手持刀具切胡萝卜 |
| Washington Square News，[Pan-fried Squashed Potatoes with Sunny Side Up Egg](https://commons.wikimedia.org/wiki/File:Pan-fried_Squashed_Potatoes_with_Sunny_Side_Up_Egg.webm) | 165 至 183 秒，取鸡蛋、敲开、入锅 |

剪辑去掉原音和未选部分，按每秒 5 帧缩放并补边到 640×480，用于板端预览。云端每秒读取一张当前帧。回放视频叠加了 CoNest 界面、测试时间和合成提问，实际展示持续时间取决于问答。在演示中显示的商品与编号均为虚构，其他音频为事先制作的测试语音和模型实时返回的回答。

## 连续场景回归包 0.2

[片段清单](../scripts/pineacam-corpus.json)逐条列明原片、作者、校验摘要和开始秒数。每段时长 5 秒，去掉原声，缩放并补边至 640×480，以 5 fps 保存为 JPEG 序列。两段旧片的新增截取范围同样以清单为准。各作品及剪辑按各自标明的许可分别提供，作者未参与本项目。素材包内清单位于根目录。

| 原片 | 作者 | 许可 |
| --- | --- | --- |
| [Fruits and Vegetables (20150209-FPAC-KLS-0001).webm](https://commons.wikimedia.org/wiki/File:Fruits_and_Vegetables_%2820150209-FPAC-KLS-0001%29.webm) | USDAgov | PD-USGov-USDA |
| [Fruits and Vegetables (20150209-FPAC-KLS-0006).webm](https://commons.wikimedia.org/wiki/File:Fruits_and_Vegetables_%2820150209-FPAC-KLS-0006%29.webm) | USDAgov | PD-USGov-USDA |
| [Fruits and Vegetables (20150209-FPAC-KLS-0011).webm](https://commons.wikimedia.org/wiki/File:Fruits_and_Vegetables_%2820150209-FPAC-KLS-0011%29.webm) | USDAgov | PD-USGov-USDA |
| [Fruits and Vegetables (20150209-FPAC-KLS-0013).webm](https://commons.wikimedia.org/wiki/File:Fruits_and_Vegetables_%2820150209-FPAC-KLS-0013%29.webm) | USDAgov | PD-USGov-USDA |
| [Cooking Chicken and Rice.webm](https://commons.wikimedia.org/wiki/File:Cooking_Chicken_and_Rice.webm) | Alabama Extension | CC0 1.0 |
| [Supermarket Grocery Products (13083756734).webm](https://commons.wikimedia.org/wiki/File:Supermarket_Grocery_Products_%2813083756734%29.webm) | USDAgov | PD-USGov-USDA |
| [How To Make Macaroni and Cheese.webm](https://commons.wikimedia.org/wiki/File:How_To_Make_Macaroni_and_Cheese.webm) | Eartley | CC BY-SA 3.0 |
| [2012 USDA Farmers Market Opening (20120601-DM-LSC-9002).webm](https://commons.wikimedia.org/wiki/File:2012_USDA_Farmers_Market_Opening_%2820120601-DM-LSC-9002%29.webm) | USDAgov | PD-USGov-USDA |
| [20160624-AMS-LSC-9000 (75-seconds).webm](https://commons.wikimedia.org/wiki/File:20160624-AMS-LSC-9000_%2875-seconds%29.webm) | USDAgov | PD-USGov-USDA |
| [How to cut a carrot.webm](https://commons.wikimedia.org/wiki/File:How_to_cut_a_carrot.webm) | Gastronomic | CC BY 3.0 |
| [Pan-fried Squashed Potatoes with Sunny Side Up Egg.webm](https://commons.wikimedia.org/wiki/File:Pan-fried_Squashed_Potatoes_with_Sunny_Side_Up_Egg.webm) | Washington Square News | CC BY 3.0 |

[CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) · [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) · [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/)。通心粉视频的剪辑和缩放帧继续以 CC BY-SA 3.0 提供。美国农业部公开素材的来源页标记为 PD-USGov-USDA。

## 独立噪声对照

仅用于离线误打断测试。每段取开始最多 40 秒，转为 16 kHz 单声道 PCM，不与家庭录音混合，不作为云端输入。各段保留原许可。摘要见 `pineacam-noise.json`。

| 文件 | 原作及作者 | 许可 |
| --- | --- | --- |
| tap.wav | [Tapsinkwaternoise](https://commons.wikimedia.org/wiki/File:Tapsinkwaternoise.ogg)，Secretlondon | [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) |
| tidy.wav | [Kitchen tidy up](https://commons.wikimedia.org/wiki/File:Kitchen_tidy_up.ogg)，starlite | 公有领域 |
| cutlery.wav | [Cutlery on table](https://commons.wikimedia.org/wiki/File:Cutlery_on_table.ogg)，thore | 公有领域 |
| fan.wav | [Ventilation fan](https://commons.wikimedia.org/wiki/File:WWS_Ventilationfan.ogg)，Work With Sounds / Technical Museum of Slovenia | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| cooking.wav | [Kitchen sounds recorded while cooking](https://commons.wikimedia.org/wiki/File:Kitchen_sounds_recorded_while_cooking.ogg)，Akum20 | [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) |
