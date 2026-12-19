"""
render.py — Renders a video from SEGMENTS_JSON env var.
Reads SEGMENTS_JSON (from generate_segments.py output), PEXELS_API_KEY.
Outputs to output/video.mp4, then compresses to output/video-compressed.mp4.
"""
import asyncio
import json
import os
import shutil
import glob
import subprocess
import sys
from pathlib import Path

import edge_tts

SCRIPT_DIR = Path(__file__).parent.parent  # repo root
TMP = Path("/tmp/daily-video-render")
TMP.mkdir(exist_ok=True)
PUBLIC_DIR = SCRIPT_DIR / "public"
PUBLIC_DIR.mkdir(exist_ok=True)
OUTPUT_DIR = SCRIPT_DIR / "output"
OUTPUT_DIR.mkdir(exist_ok=True)

VOICE = "zh-TW-HsiaoChenNeural"
CATEGORY = os.environ.get("CATEGORY", "📹 每日快報")
OUTPUT = OUTPUT_DIR / "video.mp4"
OUTPUT_COMPRESSED = OUTPUT_DIR / "video-compressed.mp4"

segments_raw = os.environ["SEGMENTS_JSON"]
SEGMENTS: list[list[str]] = json.loads(segments_raw)

sys.path.insert(0, str(SCRIPT_DIR / "scripts"))
from pexels_utils import download_pexels_video
from music_utils import download_jamendo_music


async def generate_tts(text: str, path: str) -> float:
    communicate = edge_tts.Communicate(text, voice=VOICE)
    await communicate.save(path)
    result = subprocess.run(
        ["ffprobe", "-v", "quiet", "-print_format", "json", "-show_format", path],
        capture_output=True, text=True, check=True,
    )
    return float(json.loads(result.stdout)["format"]["duration"])


def concat_audio(audio_paths: list, output_path: str) -> None:
    list_file = str(TMP / "concat_list.txt")
    with open(list_file, "w") as fh:
        for p in audio_paths:
            fh.write(f"file '{p}'\n")
    subprocess.run(
        ["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", list_file, "-c", "copy", output_path],
        check=True, capture_output=True,
    )



AI_STYLE = ("bold comic illustration, bright saturated colors, clean thick outlines, "
            "friendly cartoon characters, simple background, no signs or captions")
RULES_PATH = SCRIPT_DIR / "scripts" / "image_rules.md"
RHINO_REF = SCRIPT_DIR / "scripts" / "rhino_ref.jpg"  # ZTEAM mascot, sent to FLUX.2 as a reference image
GEMINI_MODELS_LITE = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]
CHAT_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct"  # text + vision, on the Daily Video account


# Workers AI 帳號輪替：主帳號（Daily Video）當日免費額度用完（錯誤碼 4006／429）就改用備援帳號（FB SEARCH），
# 之後同一次渲染直接用備援，不再浪費請求。同一把 CF_AI_TOKEN 兩個帳號都能用。
_CF_ACCOUNT_IDX = [0]


def cf_ai_accounts() -> list:
    return [a for a in (os.environ.get("CF_AI_ACCOUNT"), os.environ.get("CF_AI_ACCOUNT_BACKUP")) if a]


def cf_ai_post(model: str, **kwargs):
    """POST 到 Workers AI，額度用完自動換帳號。回傳 (json, 錯誤)；token/帳號缺就回 (None, 原因)。"""
    import requests
    token, accounts = os.environ.get("CF_AI_TOKEN"), cf_ai_accounts()
    if not token or not accounts:
        return None, "缺 CF_AI_TOKEN/CF_AI_ACCOUNT"
    d = None
    while _CF_ACCOUNT_IDX[0] < len(accounts):
        acct = accounts[_CF_ACCOUNT_IDX[0]]
        r = requests.post(f"https://api.cloudflare.com/client/v4/accounts/{acct}/ai/run/{model}",
                          headers={"Authorization": f"Bearer {token}"}, timeout=120, **kwargs)
        d = r.json()
        codes = {e.get("code") for e in (d.get("errors") or [])}
        if d.get("success") or not (codes & {4006} or r.status_code == 429):
            return d, None
        if _CF_ACCOUNT_IDX[0] + 1 < len(accounts):
            print(f"          ↪ Workers AI 帳號 {_CF_ACCOUNT_IDX[0] + 1} 今日額度用完，改用備援帳號")
        _CF_ACCOUNT_IDX[0] += 1
    return d, "所有 Workers AI 帳號今日額度都用完"


def ai_json(text: str, image_path: str | None = None) -> dict | None:
    """Ask Workers AI for a JSON answer; returns None (and logs why) on failure."""
    import base64, re, requests
    token, account = os.environ.get("CF_AI_TOKEN"), os.environ.get("CF_AI_ACCOUNT")
    key = os.environ.get("GEMINI_API_KEY")
    if key:  # Gemini lite first (better at following rules); Workers AI as fallback
        parts: list = [{"text": text}]
        if image_path:
            parts.insert(0, {"inline_data": {"mime_type": "image/jpeg",
                                             "data": base64.b64encode(open(image_path, "rb").read()).decode()}})
        for gm in GEMINI_MODELS_LITE:
            try:
                r = requests.post(
                    f"https://generativelanguage.googleapis.com/v1beta/models/{gm}:generateContent",
                    headers={"x-goog-api-key": key},  # 金鑰放標頭，不放網址
                    json={"contents": [{"parts": parts}],
                          "generationConfig": {"responseMimeType": "application/json", "temperature": 0.3}},
                    timeout=120)
                d = r.json()
                if r.status_code == 200:
                    out = "".join(p.get("text", "") for p in d["candidates"][0]["content"]["parts"])
                    m = re.search(r"\{.*\}", out, re.S)
                    if m:
                        return json.loads(m.group(0))
                print(f"          ⚠️ Gemini {gm} {r.status_code}: {str(d)[:160]}")
            except Exception as e:
                print(f"          ⚠️ Gemini {gm} 例外：{e!r}")
        print("          ↪ 改用 Workers AI")
    if not token or not cf_ai_accounts():
        print("          ⚠️ 缺 CF_AI_TOKEN/CF_AI_ACCOUNT，略過嚴格圖指令／檢查")
        return None
    content: list = [{"type": "text", "text": text}]
    if image_path:
        b64 = base64.b64encode(open(image_path, "rb").read()).decode()
        content.append({"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64}"}})
    try:
        d, why = cf_ai_post(CHAT_MODEL, json={"messages": [{"role": "user", "content": content}],
                                              "max_tokens": 700, "temperature": 0.3})
        if not d or not d.get("success"):
            print(f"          ⚠️ Workers AI 文字模型失敗：{why or (d or {}).get('errors')}")
            return None
        res = d.get("result") or {}
        out = res.get("response") if isinstance(res.get("response"), str) else \
            ((res.get("choices") or [{}])[0].get("message") or {}).get("content", "")
        m = re.search(r"\{.*\}", out or "", re.S)
        if not m:
            print(f"          ⚠️ 回覆不是 JSON：{(out or '')[:200]}")
            return None
        return json.loads(m.group(0))
    except Exception as e:
        print(f"          ⚠️ Workers AI 文字模型例外：{e!r}")
        return None


def write_image_prompt(text: str, hint: str, fixes: list[str]) -> tuple[str, list[str]]:
    rules = RULES_PATH.read_text(encoding="utf-8") if RULES_PATH.exists() else ""
    ask = f"""你在幫消防局宣導短片畫插圖。根據下面的旁白，寫一段英文生圖指令給 FLUX 模型，並列出驗收問題。

規則（一定要遵守）：
{rules}

寫指令的技巧：
- FLUX 看不懂否定句，不可以寫 no / not / without / avoid / don't；要用正面描述畫面「有什麼」，例如往下逃要寫 "people walking DOWN a descending staircase, heads lower than feet, next flight of stairs visible below them, high camera angle looking down"。
- 每張圖固定加上犀牛教練，指令裡要寫："Standing beside them is the rhino firefighter mascot from the reference image (red helmet, white face, big horn, red and yellow firefighter suit), coaching them with a thumbs up"（依旁白改成比讚、指著、或拿大聲公）。動作由一般民眾（人類，寫明 "a woman" 或 "a man"）來做並放在畫面前景；犀牛站在旁邊，兩隻手都在比讚或指著民眾，手上不拿東西。
- 旁白常有好幾個動作，但生圖模型一張只畫得好「一個」：從旁白挑最關鍵、最好畫的一個動作來畫（例如關門避難那段只畫「手把濕毛巾塞進關著的門下方縫隙」的特寫），其他動作交給字幕。
- 構圖要簡單：特寫或中景、一個人、少量物件；具體寫出人物位置、門的開關、煙的位置、鏡頭角度。
- 驗收問題只檢查你挑的那個動作畫對沒有，不要要求畫出旁白裡沒挑的動作。
- 60～100 個英文單字，用完整句子描述（例如 "On the wooden floor, a rolled-up wet towel lies along the entire bottom edge of the closed door"）。
- 只有旁白真的需要時才寫煙；寫到煙時一定要寫清楚煙在哪裡、被什麼擋住。
- 驗收問題 2～3 題就好，只問「關鍵動作有沒有畫對、有沒有畫成相反或危險的做法」，不要問細節（手勢、角度、有沒有戴手套這類都不問）。答『是』才合格。

旁白：{text}
參考關鍵字：{hint}
{"上一張圖被退件的原因（這次要針對修正）：" + "；".join(fixes) if fixes else ""}

只輸出 JSON：{{"prompt": "...", "checks": ["...", "..."]}}"""
    d = ai_json(ask)
    if not d or not d.get("prompt"):
        return hint, []
    return d["prompt"], list(d.get("checks") or [])


def check_image(raw_path: str, text: str, checks: list[str]) -> tuple[bool, list[str]]:
    qs = "\n".join(f"{i+1}. {q}" for i, q in enumerate(checks))
    ask = f"""這是一張消防宣導插圖，旁白是：「{text}」。
請看圖回答下列問題：
{qs}
判定原則（寬鬆）：只有以下情況才算不合格——
1. 關鍵動作畫成相反的做法，或畫出危險示範（例如潑水滅油火、往上逃、開門讓煙進來）；
2. 畫面有可讀的文字或數字（犀牛頭盔上的 ZTEAM 除外）；
3. 有受傷、流血、昏倒的人；
4. 動作的「結果」沒畫出來：旁白說關掉、熄滅、關上、蓋上的東西，在圖裡仍是開著或還在燒（例如說關瓦斯但爐火還亮著、說關門但門是開的）。
細節不完美（姿勢、角度、手套、背景物品）一律算合格。
只輸出 JSON：{{"pass": true/false, "problems": ["用中文寫不合格的原因"]}}"""
    d = ai_json(ask, raw_path)
    if d is None:
        return True, ["（無法自動檢查）"]
    return bool(d.get("pass")), list(d.get("problems") or [])


def flux_image(prompt: str, raw_path: str) -> bool:
    import base64, requests
    if not os.environ.get("CF_AI_TOKEN") or not cf_ai_accounts():
        print("          ⚠️ 缺 CF_AI_TOKEN/CF_AI_ACCOUNT")
        return False
    try:
        # FLUX.2 klein 4b: follows spatial instructions far better than schnell, ~104 neurons per 1024px image
        d, why = cf_ai_post(
            "@cf/black-forest-labs/flux-2-klein-4b",
            files={"prompt": (None, f"{prompt}, {AI_STYLE}"), "width": (None, "1024"), "height": (None, "1024"),
                   **({"input_image_0": ("rhino.jpg", RHINO_REF.read_bytes(), "image/jpeg")} if RHINO_REF.exists() else {})},
        )
        img = ((d or {}).get("result") or {}).get("image")
        if not d or not d.get("success") or not img:
            print(f"          ⚠️ AI 生圖失敗：{why or (d or {}).get('errors')}")
            return False
        with open(raw_path, "wb") as f:
            f.write(base64.b64decode(img))
        return True
    except Exception as e:
        print(f"          ⚠️ AI 生圖例外：{e!r}")
        return False


def generate_ai_image(text: str, hint: str, out_path: str, tries: int = 2) -> bool:
    """Strict prompt -> FLUX -> Gemini vision check, regenerate on failure; compose to 1080x1920."""
    import subprocess
    raw = str(TMP / "ai_raw.jpg")
    fixes: list[str] = []
    ok_any = False
    for n in range(1, tries + 1):
        prompt, checks = write_image_prompt(text, hint, fixes)
        print(f"          ✍️ 圖指令#{n}: {prompt[:160]}")
        if not flux_image(prompt, raw):
            continue
        ok_any = True
        if not checks:
            break
        passed, problems = check_image(raw, text, checks)
        print(f"          🔎 檢查#{n}: {'合格' if passed else '不合格'} {problems}")
        if passed:
            break
        fixes = problems
    if not ok_any:
        return False
    return compose_still(raw, out_path)


def compose_still(raw_path: str, out_path: str) -> bool:
    """把任意靜態圖合成 1080x1920（模糊背景＋原圖置中偏上）。壞檔回 False。"""
    try:
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", raw_path, "-filter_complex",
                        "[0]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=30:2,eq=brightness=-0.15[bg];"
                        "[0]scale=1080:-2[fg];[bg][fg]overlay=0:(H-h)/2-180",
                        "-frames:v", "1", "-q:v", "2", out_path], check=True, capture_output=True)
        return True
    except Exception as e:
        print(f"          ⚠️ 靜態圖合成失敗 {raw_path}: {e!r}")
        return False


IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp"}
ASSET_PREFIX = os.environ.get("ASSET_PREFIX", "").strip()
BG_MODE = os.environ.get("BG_MODE", "ai").strip() or "ai"


def find_prefixed_asset(index: int, exts: set) -> str | None:
    """在 public/ 找 run-scoped 資產 {ASSET_PREFIX}{index:02d}.<ext>。"""
    if not ASSET_PREFIX:
        return None
    for path in sorted(glob.glob(str(PUBLIC_DIR / f"{ASSET_PREFIX}{index:02d}.*"))):
        if os.path.splitext(path)[1].lower() in exts:
            return path
    return None


def find_user_photo(index: int) -> str | None:
    # 只認這一次上傳的照片（run-scoped 前綴）；不再讀舊版 user_bg_NN，避免撿到別人上次留下的照片
    if ASSET_PREFIX.startswith("user_"):
        return find_prefixed_asset(index, IMAGE_EXTS)
    return None


def normalize_clip(src: str, out_path: str, duration: float) -> bool:
    """學妹片段正規化：靜音、循環補滿段落時長、720x1280、30fps。壞檔回 False。"""
    try:
        probe = subprocess.run(
            ["ffprobe", "-v", "quiet", "-print_format", "json", "-show_format", src],
            capture_output=True, text=True, check=True)
        if float(json.loads(probe.stdout)["format"]["duration"]) <= 0:
            return False
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-stream_loop", "-1", "-i", src,
             "-t", f"{duration:.3f}", "-an",
             "-vf", "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,fps=30",
             "-c:v", "libx264", "-preset", "fast", "-crf", "23", "-pix_fmt", "yuv420p",
             out_path],
            check=True, capture_output=True)
        return True
    except Exception as e:
        print(f"          ⚠️ 片段正規化失敗 {src}: {e!r}")
        return False


async def main() -> None:
    print(f"📝 {len(SEGMENTS)} 個段落，開始生成...")

    audio_paths = []
    bg_names = []
    subtitles = []
    source_manifest = []
    current_time = 0.0
    print(f"🎛 BG_MODE={BG_MODE} ASSET_PREFIX={ASSET_PREFIX or '(none)'}")

    for i, (text, query) in enumerate(SEGMENTS):
        print(f"[{i+1}/{len(SEGMENTS)}] TTS: {text[:30]}...")
        audio_path = str(TMP / f"seg_{i:02d}.mp3")
        duration = await generate_tts(text, audio_path)
        audio_paths.append(audio_path)

        subtitles.append({
            "startSec": round(current_time, 3),
            "endSec": round(current_time + duration, 3),
            "text": text,
        })
        current_time += duration

        # 逐段優先序：學妹片段 → 學妹圖 → Cloudflare FLUX → 原版（使用者照片/Pexels）
        bg_name = None
        source = None
        if BG_MODE == "muse":
            clip = find_prefixed_asset(i, {".mp4"})
            if clip and normalize_clip(clip, str(PUBLIC_DIR / f"muse_clip_{i:02d}.mp4"), duration):
                bg_name, source = f"muse_clip_{i:02d}.mp4", "muse_clip"
                print(f"          🦏 學妹影片片段: {os.path.basename(clip)}")
            if bg_name is None:
                still = find_prefixed_asset(i, IMAGE_EXTS)
                if still and compose_still(still, str(PUBLIC_DIR / f"muse_img_{i:02d}.jpg")):
                    bg_name, source = f"muse_img_{i:02d}.jpg", "muse_image"
                    print(f"          🦏 學妹驗收圖: {os.path.basename(still)}")
            if bg_name is None and generate_ai_image(text, query, str(PUBLIC_DIR / f"ai_bg_{i:02d}.jpg")):
                bg_name, source = f"ai_bg_{i:02d}.jpg", "flux"
                print("          🎨 Cloudflare FLUX 插圖（學妹降級）")
        if bg_name is None:
            user_photo = find_user_photo(i)
            if user_photo:
                bg_name = os.path.basename(user_photo)
                source = "original_photo"
                print(f"          📷 使用用戶照片: {bg_name}")
            elif BG_MODE == "ai" and generate_ai_image(text, query, str(PUBLIC_DIR / f"ai_bg_{i:02d}.jpg")):
                bg_name, source = f"ai_bg_{i:02d}.jpg", "flux"
                print("          🎨 AI 插圖")
            else:
                print(f"          Pexels [{query[:40]}]...")
                bg_tmp = str(TMP / f"bg_{i:02d}.mp4")
                download_pexels_video(query, bg_tmp)
                bg_name, source = f"bg_{i:02d}.mp4", "original_pexels"
                shutil.copy(bg_tmp, PUBLIC_DIR / bg_name)
        source_manifest.append({"index": i, "source": source, "file": bg_name})
        bg_names.append(bg_name)
        print(f"          ✓ {duration:.1f}s  累計: {current_time:.1f}s")

    print("🔗 合併音軌...")
    full_audio = str(TMP / "tts_full.mp3")
    concat_audio(audio_paths, full_audio)
    shutil.copy(full_audio, PUBLIC_DIR / "tts.mp3")

    print("🎵 下載背景音樂...")
    bgm_tmp = str(TMP / "bgm.mp3")
    has_bgm = download_jamendo_music(CATEGORY, bgm_tmp)
    if has_bgm:
        shutil.copy(bgm_tmp, PUBLIC_DIR / "bgm.mp3")

    props = {
        "subtitles": subtitles,
        "audioSrc": "tts.mp3",
        "bgVideoSrcs": bg_names,
        "durationInSeconds": round(current_time + 0.5, 2),
        "category": CATEGORY,
    }
    if has_bgm:
        props["bgMusicSrc"] = "bgm.mp3"
        props["bgMusicVolume"] = 0.15

    print("🧾 段落來源 manifest:", json.dumps(source_manifest, ensure_ascii=False))
    (OUTPUT_DIR / "sources.json").write_text(
        json.dumps(source_manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"🎬 Remotion 渲染中... (總時長 {current_time:.1f}s)")
    subprocess.run(
        ["bunx", "remotion", "render", "VideoSkill", str(OUTPUT),
         "--props", json.dumps(props), "--concurrency", str(os.cpu_count() or 2)],
        check=True, cwd=str(SCRIPT_DIR),
    )
    print(f"✅ 原始: {OUTPUT} ({OUTPUT.stat().st_size // 1024 // 1024}MB)")

    print("🗜 壓縮中...")
    subprocess.run(
        ["ffmpeg", "-y", "-i", str(OUTPUT),
         "-vcodec", "libx264", "-crf", "28", "-preset", "fast",
         "-vf", "scale=720:-2", "-acodec", "aac", "-b:a", "96k",
         str(OUTPUT_COMPRESSED)],
        check=True,
    )
    print(f"✅ 壓縮後: {OUTPUT_COMPRESSED} ({OUTPUT_COMPRESSED.stat().st_size // 1024 // 1024}MB)")


if __name__ == "__main__":
    asyncio.run(main())
