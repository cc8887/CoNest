"""Custom CoNest touch UI (640 x 480) for MaixCAM2 powered by O5 Harness headless engine."""
from dataclasses import dataclass, field
from functools import lru_cache
import math
from pathlib import Path
import time
from PIL import Image, ImageDraw, ImageFont

from o5_engine import BridgeSnapshot, O5Telemetry, RECOMMENDED_VOLUME

FONT_CANDIDATES = (
    "/maixapp/share/font/SourceHanSansCN-Regular.otf",
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
)

# CoNest ocean-teal visual identity
BG = "#07161B"
SURFACE = "#102730"
SURFACE_ALT = "#16343F"
BORDER = "#224957"
MINT = "#7CECC0"
MINT_SOFT = "#143D38"
SKY = "#9BD4FF"
SKY_SOFT = "#15364A"
SUN = "#FFD684"
SUN_SOFT = "#3B3118"
CORAL = "#FF8A80"
CORAL_SOFT = "#421D1D"
WHITE = "#F4F8F6"
MUTED = "#8FAEB5"
INK = "#092227"
INK_SUB = "#1E454D"

CATEGORY_LABELS = {
    "restock": "补货清单",
    "prep_note": "备餐记录",
    "reminder": "个人提醒",
    "task": "个人任务",
}

PHASE_META = {
    "idle": ("待机", MUTED, SURFACE),
    "connecting": ("正在连接云端…", SUN, SUN_SOFT),
    "initializing": ("初始化全双工…", SUN, SUN_SOFT),
    "listening": ("正在听 · 随时说话", MINT, MINT_SOFT),
    "speaking": ("回答中 · 说话可打断", SKY, SKY_SOFT),
    "interrupted": ("已打断 · 请继续说", SUN, SUN_SOFT),
    "tool_calling": ("同步 CoNest 中…", SUN, SUN_SOFT),
    "ended": ("本次对话已结束", MUTED, SURFACE),
    "error": ("连接异常", CORAL, CORAL_SOFT),
}


def _resolve_font_path() -> str | None:
    for candidate in FONT_CANDIDATES:
        if Path(candidate).is_file():
            return candidate
    return None


@lru_cache(24)
def font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    path = _resolve_font_path()
    if path:
        return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def mmss(seconds: float) -> str:
    total = max(0, int(seconds))
    return "%02d:%02d" % divmod(total, 60)


def wrap_text(draw: ImageDraw.ImageDraw, text: str, fnt, max_width: int, max_lines: int) -> list[str]:
    if not text or max_lines <= 0:
        return []
    lines: list[str] = []
    idx = 0
    n = len(text)
    while idx < n and len(lines) < max_lines:
        if len(lines) == max_lines - 1:
            rest = text[idx:]
            if draw.textlength(rest, font=fnt) <= max_width:
                lines.append(rest)
            else:
                trimmed = ""
                for ch in rest:
                    if draw.textlength(trimmed + ch + "…", font=fnt) > max_width:
                        break
                    trimmed += ch
                lines.append((trimmed or rest[:1]) + "…")
            break
        buf = ""
        while idx < n:
            cand = buf + text[idx]
            if draw.textlength(cand, font=fnt) <= max_width or not buf:
                buf = cand
                idx += 1
            else:
                break
        lines.append(buf)
    return lines


@lru_cache(4)
def mode_icon(kind: str) -> Image.Image:
    im = Image.new("RGBA", (192, 192), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    if kind == "video":
        d.rounded_rectangle((12, 46, 128, 150), 26, fill=INK)
        d.polygon(((138, 78), (182, 52), (182, 144), (138, 118)), fill=INK)
        d.ellipse((32, 66, 54, 88), fill=MINT)
    else:
        d.rounded_rectangle((66, 16, 126, 116), 30, fill=INK)
        d.arc((44, 42, 148, 144), 0, 180, fill=INK, width=13)
        d.line((96, 142, 96, 168), fill=INK, width=13)
        d.rounded_rectangle((62, 162, 130, 176), 7, fill=INK)
    return im.resize((48, 48), Image.Resampling.LANCZOS)


@lru_cache(4)
def rounded_mask(width: int, height: int, radius: int) -> Image.Image:
    mask = Image.new("L", (width, height), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, width - 1, height - 1), radius=radius, fill=255)
    return mask


@dataclass
class O5ViewState:
    page: str = "home"  # home | live | drafts | tools | timer
    mode: str = "video"  # video | audio
    volume: int = RECOMMENDED_VOLUME
    telemetry: O5Telemetry = field(default_factory=O5Telemetry)
    bridge: BridgeSnapshot = field(default_factory=BridgeSnapshot)
    notice: str = ""
    notice_until: float = 0.0
    timer_seconds: int = 180
    timer_deadline: float | None = None
    timer_alarm: bool = False
    has_stock_o5: bool = True
    binding_ok: bool = True
    preview_image: Image.Image | None = None

    def timer_remaining(self, now: float) -> int:
        if self.timer_deadline is None:
            return self.timer_seconds
        return max(0, math.ceil(self.timer_deadline - now))

    def session_elapsed(self, now: float) -> int:
        if self.telemetry.started_at <= 0:
            return 0
        return max(0, int(now - self.telemetry.started_at))


class O5Panel:
    """Renders CoNest's custom 640 x 480 touch interface and collects touch hit targets."""

    def __init__(self, icon_path: Path | None = None):
        path = icon_path or Path(__file__).with_name("icon.png")
        if path.is_file():
            with Image.open(path) as im:
                self.logo = im.convert("RGBA").resize((38, 38), Image.Resampling.LANCZOS)
        else:
            self.logo = None
        self.targets: list[tuple[tuple[int, int, int, int], str]] = []

    def hit(self, x: int, y: int) -> str | None:
        for (l, t, r, b), action in reversed(self.targets):
            if l <= x <= r and t <= y <= b:
                return action
        return None

    def render(self, state: O5ViewState, now: float | None = None) -> Image.Image:
        t = time.monotonic() if now is None else now
        img = Image.new("RGB", (640, 480), BG)
        d = ImageDraw.Draw(img)
        self.targets = []

        def txt(x: int, y: int, val: str, sz: int, color: str = WHITE, anchor: str = "lm"):
            d.text((x, y), val, font=font(sz), fill=color, anchor=anchor)

        def pill(rect: tuple[int, int, int, int], fill: str, label: str, fg: str, sz: int = 16, outline: str | None = None):
            d.rounded_rectangle(rect, radius=(rect[3] - rect[1]) // 2, fill=fill, outline=outline, width=1 if outline else 0)
            txt((rect[0] + rect[2]) // 2, (rect[1] + rect[3]) // 2 - 1, label, sz, fg, "mm")

        def btn(
            rect: tuple[int, int, int, int],
            action: str,
            label: str,
            fill: str = SURFACE,
            fg: str = WHITE,
            sz: int = 21,
            radius: int = 16,
            outline: str | None = BORDER,
        ):
            d.rounded_rectangle(rect, radius=radius, fill=fill, outline=outline, width=1 if outline else 0)
            txt((rect[0] + rect[2]) // 2, (rect[1] + rect[3]) // 2 - 1, label, sz, fg, "mm")
            self.targets.append((rect, action))

        # Top header common brand
        if self.logo is not None:
            img.paste(self.logo, (22, 16), self.logo)
        txt(68, 35, "CoNest", 26, WHITE)
        pill((166, 20, 250, 50), MINT_SOFT, "O5 引擎", MINT, 15, outline=MINT)

        if state.page == "home":
            self._render_home(img, d, state, t, txt, pill, btn)
        elif state.page == "live":
            self._render_live(img, d, state, t, txt, pill, btn)
        elif state.page == "drafts":
            self._render_drafts(d, state, t, txt, pill, btn)
        elif state.page == "tools":
            self._render_tools(d, state, t, txt, pill, btn)
        elif state.page == "timer":
            self._render_timer(d, state, t, txt, pill, btn)

        if state.timer_alarm:
            btn((180, 12, 460, 58), "dismiss_alarm", "计时已到 · 点击关闭", SUN, INK, 19, radius=22, outline=None)

        return img

    def _render_home(self, img, d, state: O5ViewState, now: float, txt, pill, btn):
        # Host bridge status + exit button
        dot_color = MINT if state.bridge.online else SUN
        status_label = "主机已连" if state.bridge.online else "主机离线"
        d.ellipse((356, 30, 366, 40), fill=dot_color)
        txt(374, 35, status_label, 18, dot_color)
        btn((526, 14, 618, 56), "exit", "退出", SURFACE_ALT, WHITE, 19, radius=14)

        # Hero row
        txt(24, 96, "全双工智能对话", 30, WHITE)
        if not state.binding_ok:
            txt(616, 98, "未检测到 MAP 绑定", 17, CORAL, "rm")
        elif state.notice and now < state.notice_until:
            txt(616, 98, state.notice[:18], 17, SUN, "rm")
        else:
            txt(616, 98, "镜头与麦克风已关闭", 17, MUTED, "rm")

        # Two hero launch cards
        cards = (
            ("video", "start_video", "视频对话", "看得见眼前画面", "O5 视觉 · 硬件消回声", MINT),
            ("audio", "start_audio", "语音对话", "只开麦克风交流", "低功耗 · 随时可打断", SKY),
        )
        for i, (kind, action, title, sub1, tag, color) in enumerate(cards):
            x0 = 24 + i * 304
            rect = (x0, 126, x0 + 288, 306)
            d.rounded_rectangle(rect, radius=24, fill=color)
            ic = mode_icon(kind)
            img.paste(ic, (x0 + 20, 144), ic)
            d.line(((x0 + 246, 156), (x0 + 260, 170), (x0 + 246, 184)), fill=INK, width=4, joint="curve")
            txt(x0 + 22, 222, title, 30, INK)
            txt(x0 + 22, 257, sub1, 18, INK_SUB)
            txt(x0 + 22, 285, tag, 15, INK_SUB)
            self.targets.append((rect, action))

        # Middle contextual strip: staged candidates OR volume quick control
        if state.bridge.pending_count > 0:
            latest = state.bridge.items[-1] if state.bridge.items else {}
            item_name = str(latest.get("itemName") or "新候选")[:12]
            cat = CATEGORY_LABELS.get(str(latest.get("category") or "restock"), "待确认")
            d.rounded_rectangle((24, 322, 616, 386), radius=16, fill=SUN_SOFT, outline=SUN, width=1)
            pill((38, 338, 134, 370), SUN, f"待确认 {state.bridge.pending_count}", INK, 16)
            txt(148, 354, f"{cat}：{item_name}", 20, WHITE)
            btn((504, 332, 604, 376), "open_drafts", "查看", SUN, INK, 18, radius=12, outline=None)
        else:
            d.rounded_rectangle((24, 322, 616, 386), radius=16, fill=SURFACE, outline=BORDER, width=1)
            txt(42, 354, "通话音量", 19, MUTED)
            vol_note = f"{state.volume}%  推荐" if state.volume == RECOMMENDED_VOLUME else f"{state.volume}%"
            txt(270, 354, vol_note, 22, MINT if state.volume == RECOMMENDED_VOLUME else WHITE, "mm")
            btn((144, 333, 200, 375), "vol_down", "−", SURFACE_ALT, WHITE, 24, radius=12)
            btn((340, 333, 396, 375), "vol_up", "+", SURFACE_ALT, WHITE, 24, radius=12)
            if state.timer_deadline:
                txt(598, 354, "计时 " + mmss(state.timer_remaining(now)), 18, SUN, "rm")
            else:
                txt(598, 354, "随时开口可打断", 17, MUTED, "rm")

        # Bottom dock
        draft_label = f"待确认 ({state.bridge.pending_count})" if state.bridge.pending_count else "待确认列表"
        btn((24, 400, 214, 462), "open_drafts", draft_label, SURFACE, SUN if state.bridge.pending_count else WHITE, 19)
        btn((228, 400, 418, 462), "open_tools", "工具与设置", SURFACE, WHITE, 19)
        if state.has_stock_o5:
            btn((432, 400, 616, 462), "switch_stock", "切换原版 O5", SURFACE_ALT, SKY, 19)
        else:
            btn((432, 400, 616, 462), "open_timer", "本机计时", SURFACE_ALT, MINT, 19)

    def _render_live(self, img, d, state: O5ViewState, now: float, txt, pill, btn):
        tel = state.telemetry
        phase_text, phase_fg, phase_bg = PHASE_META.get(tel.phase, PHASE_META["listening"])
        if tel.phase == "tool_calling" and tel.active_tool:
            phase_text = f"{tel.active_tool}…"
        elif tel.phase == "error" and tel.error:
            phase_text = tel.error[:14]

        # Top center status pill + elapsed timer
        pill((264, 16, 496, 52), phase_bg, phase_text, phase_fg, 17, outline=phase_fg)
        right_label = f"{'AEC ' if tel.aec_ready else ''}{mmss(state.session_elapsed(now))}"
        txt(616, 35, right_label, 18, MINT if tel.aec_ready else MUTED, "rm")

        # Left main visual stage (24, 68, 408, 356) -> 384 x 288
        stage = (24, 68, 408, 356)
        if state.mode == "video":
            d.rounded_rectangle(stage, radius=20, fill="#0D1F26", outline=BORDER, width=1)
            if state.preview_image is not None:
                pv = state.preview_image
                if pv.size != (384, 288):
                    pv = pv.resize((384, 288), Image.Resampling.BILINEAR)
                img.paste(pv, (24, 68), rounded_mask(384, 288, 20))
                d.rounded_rectangle(stage, radius=20, outline=MINT if tel.phase == "listening" else SKY if tel.phase == "speaking" else BORDER, width=2)
            else:
                txt(216, 196, "正在开启松果镜头…", 21, MUTED, "mm")
                txt(216, 230, "O5 视觉实时通道准备中", 16, "#5C7D85", "mm")

            # Bottom translucent-style caption ribbon inside video stage
            cap_text = tel.error if tel.phase == "error" and tel.error else tel.caption
            if cap_text:
                lines = wrap_text(d, cap_text, font(16), 356, 2)
                box_h = 16 + len(lines) * 22
                d.rounded_rectangle((32, 348 - box_h, 400, 348), radius=12, fill="#08161C", outline="#1F424D", width=1)
                for idx, ln in enumerate(lines):
                    txt(44, 348 - box_h + 19 + idx * 22, ln, 16, CORAL if tel.phase == "error" else WHITE)
        else:
            # Audio-only animated CoNest orb stage
            d.rounded_rectangle(stage, radius=22, fill=SURFACE, outline=BORDER, width=1)
            cx, cy = 216, 174
            pulse = 0.5 + 0.5 * math.sin(now * (6.0 if tel.phase == "speaking" else 2.6))
            ring_color = SUN if tel.phase in ("interrupted", "tool_calling", "connecting") else SKY if tel.phase == "speaking" else MINT
            outer_r = int(58 + 12 * pulse)
            mid_r = int(42 + 7 * pulse)
            d.ellipse((cx - outer_r, cy - outer_r, cx + outer_r, cy + outer_r), outline=ring_color, width=2)
            d.ellipse((cx - mid_r, cy - mid_r, cx + mid_r, cy + mid_r), fill=MINT_SOFT if ring_color == MINT else SKY_SOFT if ring_color == SKY else SUN_SOFT, outline=ring_color, width=2)
            d.ellipse((cx - 24, cy - 24, cx + 24, cy + 24), fill=ring_color)
            txt(cx, cy, "O5", 20, INK, "mm")

            cap_text = tel.error if tel.phase == "error" and tel.error else (tel.caption or "镜头已关闭 · 随时开口即可打断")
            lines = wrap_text(d, cap_text, font(18), 344, 3)
            for idx, ln in enumerate(lines):
                txt(216, 272 + idx * 25, ln, 18, CORAL if tel.phase == "error" else (WHITE if tel.caption else MUTED), "mm")

        # Right telemetry & CoNest candidate sidebar (420, 68, 616, 356)
        # 1) Acoustic & AEC card
        d.rounded_rectangle((420, 68, 616, 152), radius=16, fill=SURFACE, outline=BORDER, width=1)
        txt(434, 88, "声学状态", 16, MUTED)
        aec_lbl = f"消回声 {tel.aec_db:.0f}dB" if tel.aec_db > 0.5 else ("硬件 AEC" if tel.aec_ready else "初始化中")
        txt(602, 88, aec_lbl, 15, MINT if tel.aec_ready else SUN, "rm")
        # 11-bar live audio meter from mic_db (-65..-15 dBFS)
        norm = max(0.08, min(1.0, (tel.mic_db + 62.0) / 42.0))
        if tel.phase == "speaking":
            norm = max(norm, 0.45 + 0.35 * abs(math.sin(now * 8.0)))
        for i in range(11):
            wave = 0.45 + 0.55 * abs(math.sin(now * 5.2 + i * 0.65))
            h = max(4, int(20 * norm * wave * (1.0 - abs(i - 5) / 8.5)))
            bx = 434 + i * 15
            bar_color = SKY if tel.phase == "speaking" else (SUN if tel.phase == "interrupted" else MINT)
            d.rounded_rectangle((bx, 125 - h, bx + 9, 125 + h), radius=4, fill=bar_color)

        # 2) Live CoNest staged candidates card
        d.rounded_rectangle((420, 164, 616, 356), radius=16, fill=SURFACE, outline=SUN if state.bridge.pending_count else BORDER, width=1)
        txt(434, 186, "CoNest 暂存区", 17, SUN if state.bridge.pending_count else MUTED)
        if state.bridge.pending_count > 0:
            pill((560, 173, 606, 199), SUN, str(state.bridge.pending_count), INK, 15)
            latest = state.bridge.items[-1] if state.bridge.items else {}
            cat_lbl = CATEGORY_LABELS.get(str(latest.get("category") or "restock"), "待确认")
            name_str = str(latest.get("itemName") or "")
            code_str = str(latest.get("itemCode") or "")
            pill((434, 208, 514, 232), MINT_SOFT, cat_lbl, MINT, 14)
            if code_str:
                txt(602, 220, f"#{code_str}", 15, SUN, "rm")
            for idx, ln in enumerate(wrap_text(d, name_str, font(18), 168, 2)):
                txt(434, 252 + idx * 23, ln, 18, WHITE)
            txt(434, 300, "请在个人空间确认", 14, MUTED)
            btn((434, 314, 602, 346), "cancel_latest", "撤销最新一条", SURFACE_ALT, SUN, 15, radius=10)
        else:
            hint_lines = (
                "暂无待确认条目" if state.bridge.online else "CoNest 主机未连接",
                "可语音说：",
                "“记一条补货清单”",
                "“再加一条任务…”",
            )
            for idx, ln in enumerate(hint_lines):
                txt(434, 222 + idx * 26, ln, 15, WHITE if idx == 0 else MUTED)

        # Bottom action bar (y: 374..462)
        switch_label = "切纯语音" if state.mode == "video" else "切视频"
        btn((24, 378, 196, 460), "toggle_mode", switch_label, SURFACE_ALT, SKY if state.mode == "video" else MINT, 21)
        if tel.phase in ("ended", "error"):
            btn((210, 378, 428, 460), "reconnect", "重新连接", MINT, INK, 22, outline=None)
        else:
            center_label = f"查看待确认 ({state.bridge.pending_count})" if state.bridge.pending_count else f"音量 {state.volume}% · 硬件消回声"
            if state.bridge.pending_count:
                btn((210, 378, 428, 460), "open_drafts", center_label, SUN_SOFT, SUN, 19, outline=SUN)
            else:
                d.rounded_rectangle((210, 378, 428, 460), radius=16, fill=SURFACE, outline=BORDER, width=1)
                txt(319, 410, f"音量 {state.volume}%", 19, WHITE, "mm")
                txt(319, 437, "说话即可随时打断", 15, MUTED, "mm")
        btn((442, 378, 616, 460), "end_call", "结束对话", CORAL, "#2A0D0E", 23, outline=None)

    def _render_drafts(self, d, state: O5ViewState, now: float, txt, pill, btn):
        txt(616, 35, "待确认候选", 20, SUN, "rm")
        d.rounded_rectangle((24, 72, 616, 114), radius=12, fill=SURFACE, outline=BORDER, width=1)
        banner = (
            f"共 {state.bridge.pending_count} 条待确认 · 正式建单请到电脑/手机 CoNest 个人空间确认"
            if state.bridge.online
            else "当前未连接到 CoNest 主机，无法同步待确认候选"
        )
        txt(38, 93, banner, 16, SUN if state.bridge.pending_count else MUTED)

        items = list(reversed(state.bridge.items))[:4]
        if not items:
            d.rounded_rectangle((24, 128, 616, 376), radius=18, fill=SURFACE, outline=BORDER, width=1)
            txt(320, 236, "当前没有待确认候选", 24, WHITE, "mm")
            txt(320, 274, "在对话中说“记一条补货清单 / 记一条待办任务”即可暂存", 17, MUTED, "mm")
        else:
            for idx, item in enumerate(items):
                y0 = 126 + idx * 64
                d.rounded_rectangle((24, y0, 616, y0 + 54), radius=14, fill=SURFACE, outline=BORDER, width=1)
                cat = CATEGORY_LABELS.get(str(item.get("category") or "restock"), "待确认")
                pill((36, y0 + 13, 120, y0 + 41), MINT_SOFT, cat, MINT, 14)
                name_lines = wrap_text(d, str(item.get("itemName") or ""), font(19), 360, 1)
                name = name_lines[0] if name_lines else ""
                code = str(item.get("itemCode") or "")
                txt(134, y0 + 27, name, 19, WHITE)
                if code:
                    txt(598, y0 + 27, f"编号 {code}", 17, SUN, "rm")
                else:
                    txt(598, y0 + 27, f"v{item.get('revision', '')}", 16, MUTED, "rm")

        btn((24, 396, 186, 462), "refresh_drafts", "刷新", SURFACE_ALT, MINT, 20)
        if state.bridge.pending_count > 0:
            btn((200, 396, 370, 462), "cancel_latest", "撤销最新", SURFACE_ALT, SUN, 20)
            btn((384, 396, 502, 462), "cancel_all", "清空", CORAL_SOFT, CORAL, 20, outline=CORAL)
            btn((516, 396, 616, 462), "back", "返回", SURFACE, WHITE, 20)
        else:
            btn((200, 396, 616, 462), "back", "返回", MINT, INK, 22, outline=None)

    def _render_tools(self, d, state: O5ViewState, now: float, txt, pill, btn):
        txt(616, 35, "工具与设置", 20, MUTED, "rm")

        # Volume control card
        d.rounded_rectangle((24, 78, 616, 158), radius=18, fill=SURFACE, outline=BORDER, width=1)
        txt(44, 106, "通话扬声器音量", 21, WHITE)
        txt(44, 136, "官方推荐 14%，过大可能降低硬件消回声效果", 15, MUTED)
        btn((388, 94, 448, 142), "vol_down", "−", SURFACE_ALT, WHITE, 26, radius=12)
        txt(496, 118, f"{state.volume}%", 24, MINT if state.volume == RECOMMENDED_VOLUME else SUN, "mm")
        btn((544, 94, 604, 142), "vol_up", "+", SURFACE_ALT, WHITE, 26, radius=12)

        # Quick utility cards
        btn((24, 174, 312, 254), "open_timer", "本机倒计时 · " + mmss(state.timer_remaining(now)), SURFACE, WHITE, 20)
        if state.has_stock_o5:
            btn((328, 174, 616, 254), "switch_stock", "切换 原版 O5 Harness", SURFACE_ALT, SKY, 20)
        else:
            btn((328, 174, 616, 254), "vol_reset", "恢复推荐音量 14%", SURFACE_ALT, MINT, 20)

        # Device & bridge summary card
        d.rounded_rectangle((24, 270, 616, 376), radius=18, fill=SURFACE, outline=BORDER, width=1)
        txt(44, 298, "CoNest O5 运行架构", 19, MINT)
        txt(44, 328, f"局域网桥接：{state.bridge.host_label}（{'在线' if state.bridge.online else '离线'}）", 16, WHITE)
        txt(44, 354, "前台界面：CoNest 自研触屏 · 语音引擎：O5 Harness 1.1.13 无屏硬件 AEC", 15, MUTED)

        btn((24, 396, 616, 462), "back", "返回首页", MINT, INK, 22, outline=None)

    def _render_timer(self, d, state: O5ViewState, now: float, txt, pill, btn):
        txt(616, 35, "本机倒计时", 20, MINT, "rm")
        txt(320, 172, mmss(state.timer_remaining(now)), 96, SUN, "mm")
        btn((24, 268, 204, 346), "timer_less", "− 1 分钟", SURFACE, WHITE, 22)
        btn((220, 268, 420, 346), "timer_toggle", "暂停" if state.timer_deadline else "开始", MINT, INK, 23, outline=None)
        btn((436, 268, 616, 346), "timer_more", "+ 1 分钟", SURFACE, WHITE, 22)
        btn((24, 376, 304, 458), "timer_reset", "重设", SURFACE_ALT, WHITE, 22)
        btn((320, 376, 616, 458), "back", "返回", SUN, INK, 22, outline=None)
