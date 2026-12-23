# 松果 CAM 独立回归工具

这些脚本留给开发人员使用。[应用安装包](../pineacam-package.py)只接收 [运行清单](../../pineacam-client/app.yaml)中的文件。请将回归工具、媒体和设备配置留在应用目录之外。

- 执行脚本时把 `pineacam-client` 加入 `PYTHONPATH`。`fixtures/` 和 `noise/` 使用[已授权素材](../../pineacam-client/SOURCES.md)。`visual_check.py` 默认处理图片，`barge_check.py` 使用数字输入，均可关闭现场采集运行。
- `corpus_check.py` 和 `replay.py` 只使用预设输入，脚本旁的 `state/` 放单独的测试网关地址、公开证书和配对状态。使用 [限定素材的网关](../pineacam-demo.mjs)，与实际通话分开。`replay.py` 使用屏幕和外放，`corpus_check.py` 使用数字输出。
- `hardware_check.py`、`acoustic_check.py` 和 `visual_check.py --camera-only` 会用到真实传感器，属于独立的本地硬件诊断。启动前需确认现场允许相应采集。日常回归直接在仓库根目录运行 `python -B -m unittest discover -s pineacam-client` 和 `pnpm test:offline` 即可。

- `barge_check.py --short-delay` 在 27 ms 主回声路径下测试，加 `--kitchen` 或 `--kitchen --unseen` 时随机选择 20–60 ms。去掉 `--short-delay` 的两组厨房测试使用 128–185 ms。需在安装了 NumPy 和 libspeexdsp.so.1 的环境运行。
- `barge_check.py --echo` 用同一段播放和同一份噪声生成无插话与合成插话对照。按 30%、40%、60% 音量分别取播放参考，模拟线性、放大、饱和失真和中途改变回声路径四类情况，各 24 组。加 `--unseen` 换一批随机参数，语音文件仍会复用。板端可用 `--echo --quick --unseen` 每类抽取前 6 组。需准备 `fixtures/` 中的 `ask_long.wav`、`ask3.wav`、`ask.wav`、`short.wav` 和 `ref.wav`。输出按数字采样统计旧检测条件的命中、提前检出和漏检。自 0.4.3 起仅用于回声诊断，命中不再控制播放。
- `digital_duplex.py` 仅用于开发目录。需要临时 TLS 网关和独立的 `state/` 配对，设备端地址必须是 `127.0.0.1`，可通过 SSH 反向转发到电脑。请使用与本机同名的 640 像素包装图、两段公开画面和合成提问 WAV。该脚本只模拟屏幕、录音及播放，实际向模型发送数字信号，不能和正式配对共用目录。默认检查连续四轮、无本地切断、未换代和无丢块。传入 `--manual-stop` 可在第一轮模拟点停止回答，验证仅切断一次。测试结束销毁临时身份和目录。

- `pcm_check.py` 在 Linux 上以独立 ALSA 配置把实际 aplay 写入临时文件并使用 null 设备，模拟收音和网络抖动。仅需合成语音 `fixtures/ask_long.wav`、客户端依赖、libspeexdsp 和 aplay。此项只检查数字输出，不能证明物理喇叭音质。

- `correction_check.py` 使用 [合成脚本](../pineacam-fixtures.ps1)生成的 `poem_far.wav` 和 `switch_language.wav`。在独立回归目录的 `fixtures/` 放这两个文件，用 NumPy 和 libspeexdsp 比较八条模拟回声路径下的弱插话和无插话输入。检查整句与后半句的人声保留程度及纯回声残留，无需真实传感器或云端请求。

- `install_duplex.py` 在独立目录校验并安装可选 ARM64 依赖。`fusion_check.py --turns 50` 使用实际录放音线程、离线识别和回声模拟，替换传感器、扬声器和网络。依赖、运行命令和验收口径见[本机辅助插话](../../docs/conest/pineacam-local-barge.md)。两者都留在安装包外。

- `recovery_check.py` 只对本次测试的辅助子进程发送信号，先模拟退出，再模拟无响应，再次退出后验证手动重试。模拟界面点选、收音、播放、帧与网关。请在板端空闲时运行，准备同一组 `fixtures/` 和辅助依赖。脚本检查进程归属、持续收发、会话不换代、重启前后插话、退出后无遗留进程。正式安装包中没有故障注入入口。

实际设备的使用和网关说明见 [0.5.1 实时对话](../../docs/conest/pineacam-live.md)。
