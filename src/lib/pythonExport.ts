export interface ExportFile {
  filename: string;
  language: string;
  description: string;
  content: string;
}

export const PYTHON_EXPORT_FILES: ExportFile[] = [
  {
    filename: 'main.py',
    language: 'python',
    description: 'Backend FastAPI con endpoints /api/analysis y /api/discord listos para auto-alojamiento.',
    content: `import os
import json
from urllib.parse import urlparse
import httpx
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from google import genai
from google.genai import types

app = FastAPI(title="Meridian SMC Backend")

ALLOWED_ORIGINS = os.getenv("ALLOWED_ORIGINS", "http://localhost:3000").split(",")
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
)

ALLOWED_DISCORD_HOSTS = {
    "discord.com",
    "discordapp.com",
    "canary.discord.com",
    "ptb.discord.com",
}

SMC_SYSTEM_INSTRUCTION = """Eres un analista institucional SMC/ICT sniper especializado en BTCUSDT con filtro macro DXY.
Responde en español profesional con:
## 1. Sesgo Macro y Sesión UTC
## 2. Filtro Macro DXY
## 3. Liquidez Clave y Zonas SMC
## 4. Plan Operativo Tentativo (entrada, invalidación, TP y RR)
## 5. Lectura del Backtest y Gestión de Riesgo
Usa exclusivamente las métricas recibidas. Sé conciso."""


class AnalysisRequest(BaseModel):
    context: dict
    note: str | None = None


class DiscordRequest(BaseModel):
    webhookUrl: str | None = None
    title: str = "Meridian SMC — Informe BTCUSDT"
    report: str = ""
    summary: str = ""
    color: int = 0x3B82F6
    fields: list[dict] = []


def validate_discord_webhook(raw_url: str) -> str:
    parsed = urlparse(raw_url.strip())
    if parsed.scheme != "https" or parsed.hostname not in ALLOWED_DISCORD_HOSTS:
        raise HTTPException(status_code=400, detail="Webhook URL de Discord inválida.")
    if not parsed.path.startswith("/api/webhooks/"):
        raise HTTPException(status_code=400, detail="Ruta de webhook inválida.")
    return parsed.geturl()


@app.post("/api/analysis")
async def generate_analysis(payload: AnalysisRequest):
    api_key = os.getenv("GEMINI_API_KEY")
    if not api_key:
        raise HTTPException(status_code=503, detail="GEMINI_API_KEY no configurada en entorno.")

    client = genai.Client(api_key=api_key)
    prompt = f"Snapshot BTCUSDT/DXY:\\n\\n\`\`\`json\\n{json.dumps(payload.context, ensure_ascii=False, indent=2)[:14000]}\\n\`\`\`"
    if payload.note:
        prompt += f"\\nNota del trader: {payload.note[:400]}"

    try:
        interaction = client.interactions.create(
            model="gemini-helium",
            input=prompt,
            system_instruction=SMC_SYSTEM_INSTRUCTION,
            store=False,
        )
        text = (interaction.output_text or "").strip()
        if not text:
            raise HTTPException(status_code=502, detail="El modelo no devolvió contenido.")
        return {"report": text, "model": "gemini-helium"}
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Error Gemini: {str(exc)[:200]}")


@app.post("/api/discord")
async def send_discord(payload: DiscordRequest):
    raw_url = (payload.webhookUrl or os.getenv("DISCORD_WEBHOOK_URL") or "").strip()
    if not raw_url:
        raise HTTPException(status_code=400, detail="Falta Discord Webhook URL.")
    webhook_url = validate_discord_webhook(raw_url)
    description = (payload.report or payload.summary).strip()[:3900]
    if not description:
        raise HTTPException(status_code=400, detail="Informe vacío.")

    body = {
        "username": "Meridian SMC",
        "embeds": [
            {
                "title": payload.title[:200],
                "description": description,
                "color": payload.color,
                "fields": payload.fields[:8],
                "footer": {"text": "Análisis técnico informativo, no asesoría financiera."},
            }
        ],
    }
    async with httpx.AsyncClient(timeout=8.0) as client:
        resp = await client.post(webhook_url, json=body)
        if resp.status_code >= 400:
            raise HTTPException(status_code=502, detail=f"Discord HTTP {resp.status_code}")
    return {"ok": True}
`,
  },
  {
    filename: 'bot.py',
    language: 'python',
    description: 'Bot opcional de Discord con comandos !btc, !dxy y !backtest.',
    content: `import os
import httpx
import discord
from discord.ext import commands

TOKEN = os.getenv("DISCORD_BOT_TOKEN")
if not TOKEN:
    raise RuntimeError("Configura DISCORD_BOT_TOKEN en el entorno.")

intents = discord.Intents.default()
intents.message_content = True
bot = commands.Bot(command_prefix="!", intents=intents)


async def fetch_btc_candles(interval: str = "15m", limit: int = 120):
    allowed = {"5m", "15m", "1h", "4h", "1d"}
    if interval not in allowed:
        interval = "15m"
    url = f"https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval={interval}&limit={limit}"
    async with httpx.AsyncClient(timeout=7.0) as client:
        r = await client.get(url)
        r.raise_for_status()
        return [
            {
                "t": int(row[0] / 1000),
                "o": float(row[1]),
                "h": float(row[2]),
                "l": float(row[3]),
                "c": float(row[4]),
            }
            for row in r.json()
        ]


async def fetch_dxy_snapshot():
    url = "https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=15m&range=5d"
    headers = {"User-Agent": "Mozilla/5.0"}
    async with httpx.AsyncClient(timeout=7.0) as client:
        r = await client.get(url, headers=headers)
        r.raise_for_status()
        res = r.json()["chart"]["result"][0]
        closes = [c for c in res["indicators"]["quote"][0]["close"] if c is not None]
        if len(closes) < 2:
            raise ValueError("Sin velas DXY")
        return closes[-1], ((closes[-1] - closes[-20]) / closes[-20]) * 100 if len(closes) >= 20 else 0.0


def calc_fvg_backtest(candles: list[dict], rr: float = 2.0):
    wins = losses = open_trades = 0
    for i in range(2, len(candles) - 1):
        c1, c3 = candles[i - 2], candles[i]
        is_bull = c3["l"] > c1["h"]
        is_bear = c3["h"] < c1["l"]
        if not (is_bull or is_bear):
            continue
        top = c3["l"] if is_bull else c1["l"]
        bottom = c1["h"] if is_bull else c3["h"]
        entry = (top + bottom) / 2
        sl = bottom if is_bull else top
        risk = abs(entry - sl)
        if risk <= 0:
            continue
        tp = entry + risk * rr if is_bull else entry - risk * rr
        filled_idx = None
        for k in range(i + 1, min(len(candles), i + 30)):
            if (is_bull and candles[k]["l"] <= entry) or (is_bear and candles[k]["h"] >= entry):
                filled_idx = k
                break
        if filled_idx is None:
            continue
        outcome = "open"
        for k in range(filled_idx, len(candles)):
            if is_bull:
                if candles[k]["l"] <= sl:
                    outcome = "loss"
                    break
                if k > filled_idx and candles[k]["h"] >= tp:
                    outcome = "win"
                    break
            else:
                if candles[k]["h"] >= sl:
                    outcome = "loss"
                    break
                if k > filled_idx and candles[k]["l"] <= tp:
                    outcome = "win"
                    break
        if outcome == "win":
            wins += 1
        elif outcome == "loss":
            losses += 1
        else:
            open_trades += 1
    closed = wins + losses
    wr = round((wins / closed) * 100, 1) if closed else 0.0
    return wins, losses, open_trades, wr


@bot.command(name="btc")
async def cmd_btc(ctx, interval: str = "15m"):
    candles = await fetch_btc_candles(interval, 100)
    last = candles[-1]
    high_20 = max(c["h"] for c in candles[-20:])
    low_20 = min(c["l"] for c in candles[-20:])
    await ctx.send(
        f"**BTCUSDT ({interval})** — Precio: \`\${last['c']:,.2f}\` | "
        f"Rango 20v: \`\${low_20:,.2f}\` – \`\${high_20:,.2f}\`"
    )


@bot.command(name="dxy")
async def cmd_dxy(ctx):
    price, chg = await fetch_dxy_snapshot()
    sesgo = "Presión Risk-Off (BTC cautela)" if chg > 0.08 else "Viento a favor Risk-On (BTC alcista)" if chg < -0.08 else "Neutral"
    await ctx.send(f"**DXY (DX-Y.NYB)** — \`{price:.3f}\` ({chg:+.2f}%) · {sesgo}")


@bot.command(name="backtest")
async def cmd_backtest(ctx, interval: str = "15m", rr: float = 2.0):
    rr = max(1.0, min(5.0, rr))
    candles = await fetch_btc_candles(interval, 200)
    w, l, o, wr = calc_fvg_backtest(candles, rr)
    await ctx.send(
        f"**Backtest FVG BTCUSDT ({interval}, RR 1:{rr})** -> "
        f"Wins: \`{w}\` | Losses: \`{l}\` | Open: \`{o}\` | Win Rate: \`{wr}%\`"
    )


if __name__ == "__main__":
    bot.run(TOKEN)
`,
  },
  {
    filename: 'requirements.txt',
    language: 'text',
    description: 'Dependencias Python para FastAPI, Gemini SDK y bot Discord.',
    content: `fastapi>=0.115.0
uvicorn>=0.32.0
httpx>=0.28.0
pydantic>=2.9.0
google-genai>=1.0.0
discord.py>=2.4.0
`,
  },
  {
    filename: '.env.example',
    language: 'bash',
    description: 'Variables de entorno requeridas (nunca hardcodear credenciales).',
    content: `GEMINI_API_KEY=your_gemini_api_key
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...
DISCORD_BOT_TOKEN=your_discord_bot_token
ALLOWED_ORIGINS=http://localhost:3000
`,
  },
];
