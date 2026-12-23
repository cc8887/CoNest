"""Touch UI for the 640 x 480 MaixCAM2 display."""
from functools import lru_cache
import time
from PIL import Image, ImageDraw, ImageFont

FONT = "/maixapp/share/font/SourceHanSansCN-Regular.otf"
BG, CARD, WHITE, FAINT = "#0A1E24", "#1A373E", "#F6F8F2", "#A8C2C6"
MINT, SUN, ROSE, INK = "#89E8C4", "#FFD684", "#FF9F94", "#103137"
SKY = "#B9D8FF"
STATUS = {"setup": "请配置主机", "offline": "主机离线", "connecting": "正在连接", "ready": "主机已连接",
          "pair_again": "请重新配对", "certificate": "证书不匹配", "camera": "相机未就绪",
          "congested": "传输拥堵", "frame_error": "画面传输中断", "audio_error": "录放音异常",
          "cloud_error": "模型连接中断", "timeout": "连接或通话超时", "busy": "设备忙",
          "unavailable": "云服务未配置", "retake": "文字不清，请重拍", "pair": "等待配对",
          "waiting": "正在连接模型", "listening": "正在听", "speaking": "正在回答",
          "checking": "正在识别", "photo": "对准包装后拍照", "local": "仅本机预览",
          "protocol": "连接异常", "unauthorized": "配对已失效", "ended": "本次已结束"}


@lru_cache(20)
def font(size):
    return ImageFont.truetype(FONT, size)


def mmss(seconds):
    return "%02d:%02d" % divmod(max(0, int(seconds)), 60)


@lru_cache(2)
def symbol(mode):
    im = Image.new("RGBA", (224, 224))
    draw = ImageDraw.Draw(im)
    if mode == "video":
        draw.rounded_rectangle((8, 49, 149, 177), 28, fill=INK)
        draw.polygon(((162, 87), (215, 57), (215, 169), (162, 139)), fill=INK)
        draw.ellipse((31, 71, 55, 95), fill=MINT)
    else:
        draw.rounded_rectangle((77, 13, 147, 136), 35, fill=INK)
        draw.arc((50, 41, 174, 166), 0, 180, fill=INK, width=15)
        draw.line((112, 160, 112, 198), fill=INK, width=15)
        draw.rounded_rectangle((72, 191, 152, 206), 7, fill=INK)
    return im.resize((56, 56), Image.Resampling.LANCZOS)


class Panel:
    def __init__(self):
        from pathlib import Path
        with Image.open(Path(__file__).with_name("icon.png")) as icon:
            self.logo = icon.convert("RGBA").resize((44, 44), Image.Resampling.LANCZOS)
        self.targets = []

    def hit(self, x, y):
        for (left, top, right, bottom), action in self.targets:
            if left <= x <= right and top <= y <= bottom:
                return action

    def render(self, ui, preview=None):
        img = Image.new("RGB", (640, 480), BG)
        d = ImageDraw.Draw(img)
        self.targets = []

        def text(x, y, value, size, color=WHITE, anchor="lm"):
            d.text((x, y), value, font=font(size), fill=color, anchor=anchor)

        def button(rect, action, title, color=CARD, size=25):
            x, y, r, b = rect
            d.rounded_rectangle(rect, radius=17, fill=color)
            text((x+r)//2, (y+b)//2-2, title, size, WHITE if color == CARD else INK, "mm")
            self.targets.append((rect, action))

        def meter(x, y, width, height):
            for i in range(17):
                amplitude = min(1, ui.level / 1900)
                h = 3 + round(height * amplitude * (1-abs(i-8)/11))
                left = x + i*width//17
                d.rounded_rectangle((left, y-h, left+width//34, y+h), radius=3, fill=MINT)

        img.paste(self.logo, (24, 18), self.logo)
        text(80, 39, "CoNest", 29)
        page, state = ui.page, ui.state
        if page == "home":
            color = MINT if ui.ready else SUN
            d.ellipse((348, 35, 358, 45), fill=color)
            text(371, 39, STATUS.get(state, "正在连接")[:6], 20, color)
            button((512, 12, 616, 68), "exit", "退出", size=21)
            if ui.code:
                text(24, 115, "在主机输入配对码", 26)
                text(615, 112, ui.code, 39, SUN, "rm")
            else:
                text(24, 113, "开始对话", 34)
                text(614, 118, "麦克风和镜头已关闭", 20, FAINT, "rm")
            cards = (("video", "视频对话", "让助手看见你眼前的事物", MINT),
                     ("audio", "语音对话", "只开麦克风，随时聊一聊", SKY))
            for i, (key, title, hint, color) in enumerate(cards):
                x = 24+i*304
                rect = (x, 158, x+288, 357)
                d.rounded_rectangle(rect, radius=25, fill=color if ui.ready else CARD)
                ink, sub = (INK, "#234854") if ui.ready else (WHITE, FAINT)
                if not ui.ready:
                    d.rounded_rectangle((x+20, 176, x+83, 239), radius=18, fill=color)
                icon = symbol(key)
                img.paste(icon, (x+24, 180), icon)
                if ui.ready:
                    d.line(((x+242, 189), (x+258, 205), (x+242, 221)), fill=ink, width=4, joint="curve")
                text(x+22, 270, title, 31, ink)
                text(x+22, 319, hint, 19, sub)
                if ui.ready:
                    self.targets.append((rect, key))
            button((24, 386, 202, 458), "tools", "更多工具", size=22)
            notice = STATUS.get(ui.notice) if time.monotonic() < ui.notice_until else ""
            if not ui.ready and state not in ("connecting", "pair"):
                button((223, 386, 616, 458), "retry", "重新连接主机", SUN, 22)
            elif ui.deadline:
                text(614, 421, "计时剩余  " + mmss(ui.remaining()), 21, SUN, "rm")
            elif notice:
                text(614, 421, notice, 22, SUN, "rm")
            else:
                text(614, 421, "每次开始前，都会请你确认" if ui.ready else "请检查 Wi-Fi 和主机",
                     20, FAINT, "rm")
        elif page == "tools":
            text(614, 39, "更多工具", 22, FAINT, "rm")
            has_o5 = bool(getattr(ui, "has_o5_stock", False) or getattr(ui, "has_o5_conest", False))
            if has_o5:
                button((24, 86, 312, 152), "local", "本机预览 · 不上传", size=22)
                button((328, 86, 616, 152), "timer", "本机计时 · " + mmss(ui.remaining()), size=22)
                if ui.ready:
                    button((24, 168, 616, 234), "photo", "拍照读包装   ·   单图上云", SKY, size=23)
                else:
                    text(320, 201, "连接主机后可以拍照读包装", 21, FAINT, "mm")
                if getattr(ui, "has_o5_stock", False) and getattr(ui, "has_o5_conest", False):
                    button((24, 256, 312, 352), "launch_o5_stock", "原版 O5 Harness", SUN, size=22)
                    button((328, 256, 616, 352), "launch_o5_conest", "CoNest O5 结合版", MINT, size=22)
                elif getattr(ui, "has_o5_stock", False):
                    button((24, 256, 616, 352), "launch_o5_stock", "切换至 原版 O5 Harness", SUN, size=23)
                else:
                    button((24, 256, 616, 352), "launch_o5_conest", "切换至 CoNest O5 结合版", MINT, size=23)
                button((24, 383, 616, 458), "end", "返回", CARD)
            else:
                button((24, 97, 616, 171), "local", "本机预览   ·   不上传")
                button((24, 187, 616, 261), "timer", "本机计时   ·   " + mmss(ui.remaining()))
                if ui.ready:
                    button((24, 277, 616, 351), "photo", "拍照读包装   ·   单图上云", SKY)
                else:
                    text(320, 314, "连接主机后可以拍照读包装", 22, FAINT, "mm")
                button((24, 383, 616, 458), "end", "返回", MINT)
        elif page == "timer":
            text(613, 39, "本机计时", 21, MINT, "rm")
            text(320, 173, mmss(ui.remaining()), 101, SUN, "mm")
            button((24, 271, 202, 349), "less", "− 1 分钟")
            button((220, 271, 419, 349), "toggle", "暂停" if ui.deadline else "开始", MINT)
            button((437, 271, 615, 349), "more", "+ 1 分钟")
            button((24, 375, 300, 458), "reset", "重设")
            button((319, 375, 615, 458), "end", "返回", SUN)
        elif page == "consent":
            text(614, 39, "仅限本次", 21, MINT, "rm")
            title, media = {
                "video": ("视频对话", "发送麦克风声音和镜头画面（每秒一帧）"),
                "audio": ("语音对话", "只发送麦克风声音，镜头保持关闭"),
                "photo": ("拍照读包装", "点击拍照后发送一张图片，不开启麦克风"),
            }[ui.mode]
            text(24, 119, title, 35)
            if ui.reply_cuts and ui.mode in ("audio", "video"):
                button((351, 83, 616, 150), "local_barge",
                       "语音打断  ·  " + ("开" if ui.local_barge else "关"),
                       MINT if ui.local_barge else CARD, 21)
            text(24, 182, media, 24)
            text(24, 229, "经 CoNest 主机发送到 MAP 云端", 23, SUN)
            text(24, 287, "请先告知在场人员，避开隐私内容。", 21, FAINT)
            text(24, 326, "最长 15 分钟，点结束或断线会停止采集。", 21, FAINT)
            button((24, 382, 234, 458), "end", "取消")
            button((250, 382, 616, 458), "allow", "同意并开始", MINT)
        else:
            scope = {"local": "本机预览", "audio": "云端语音", "video": "云端音视频",
                     "photo": "单图识别"}[ui.mode]
            if ui.audio and not ui.alarm:
                button((186, 10, 246, 68), "quieter", "−", size=29)
                text(291, 38, str(ui.volume)+"%", 22, MINT, "mm")
                button((336, 10, 396, 68), "louder", "+", size=29)
            active = ui.audio is not None or ui.cam is not None
            color = SUN if ui.mode != "local" else MINT
            text(614, 39, (scope if active else "本次剩余") + "    " + mmss(ui.ttl()), 21, color, "rm")
            if preview is not None:
                img.paste(preview, (24, 81))
                if ui.mode == "video":
                    text(511, 105, STATUS.get(state, "")[:6], 25, MINT, "mm")
                    meter(424, 147, 180, 13)
                    if ui.result:
                        name, _, code = ui.result.rpartition("  ")
                        text(511, 200, name[:9], 21, WHITE, "mm")
                        text(511, 244, code, 32, SUN, "mm")
                    else:
                        hint = {"retake": "未读清，请靠近", "checking": "核对当前包装…"}.get(ui.review)
                        button((410, 187, 616, 259), "inspect", hint or "读当前包装", size=20)
                    button((410, 275, 616, 357), "auto", "自动读包装  " + (
                        "已达上限" if ui.review_count >= 12 else "开" if ui.auto else "关"),
                        SUN if ui.auto else CARD, 18)
                else:
                    text(414, 160, STATUS.get(state, "")[:8], 21, MINT)
                    text(414, 219, "麦克风已关闭", 20, FAINT)
            elif ui.result:
                text(320, 128, "请核对包装原文", 25, SUN, "mm")
                text(320, 204, ui.result[:18], 28, WHITE, "mm")
                text(320, 255, ui.result[18:36], 26, WHITE, "mm")
            else:
                text(320, 138, STATUS.get(state, "准备中"), 36, WHITE, "mm")
                meter(158, 233, 340, 52)
                tip = "可以直接说话，镜头已关闭" if ui.mode == "audio" else "正在准备画面"
                if state == "waiting":
                    tip = "连接成功后就可以说话"
                if ui.mode == "photo":
                    tip = "麦克风已关闭"
                text(320, 323, tip, 22, FAINT, "mm")
            if ui.mode == "local":
                button((24, 380, 616, 458), "end", "关闭镜头", MINT)
            elif ui.mode == "photo":
                if state == "photo" and preview is not None:
                    button((24, 380, 296, 458), "snap", "拍照识别", MINT)
                elif state in ("ready", "retake"):
                    button((24, 380, 296, 458), "again", "返回首页")
                button((312, 380, 616, 458), "end", "结束", ROSE)
            elif ui.audio and state != "waiting":
                button((24, 380, 198, 458), "interrupt", "停止回答" if ui.reply_cuts else "打断重说", size=23)
                if not ui.reply_cuts:
                    text(320, 419, "由模型判断", 21, FAINT, "mm")
                else:
                    now = time.monotonic()
                    if ui.paused_turn and ui.paused_turn == ui.turn:
                        d.rounded_rectangle((211, 380, 429, 458), radius=17, fill=CARD)
                        text(320, 419, "正在听你插话", 21, SUN, "mm")
                    elif ui.stopped_at and now-ui.stopped_at < 1.6:
                        d.rounded_rectangle((211, 380, 429, 458), radius=17, fill=CARD)
                        text(320, 419, "已停止本轮", 21, MINT, "mm")
                    else:
                        button((211, 380, 429, 458), "assist_start",
                               "语音打断 · " + ("开" if ui.local_barge else "关"),
                               MINT if ui.local_barge else CARD, 21)
                button((442, 380, 616, 458), "end", "结束", ROSE)
            else:
                # Keep the hang-up button under the same finger during connection.
                button((442, 380, 616, 458), "end", "结束", ROSE)
        if ui.alarm:
            if page == "live":
                button((18, 12, 281, 68), "dismiss", "计时结束  ·  知道了", SUN, 20)
            else:
                button((19, 365, 620, 469), "dismiss", "计时结束    ·    知道了", SUN)
                self.targets = self.targets[-1:]
        return img
