# PunchCut

Minimalist web studio that finds the funniest moments in any video, cross-analyzes live YouTube viral Shorts meta, cuts vertical 1080×1920 Shorts with burned-in captions & clickbait hook banners, and generates 10 ranked titles, hashtags, SEO descriptions, and tags.

## Deploy on Render (24/7)

1. Go to [render.com](https://render.com) → **New +** → **Blueprint** (or **Web Service**).
2. Connect this GitHub repository (`flipperskeri-max/punchcut`).
3. Render detects `render.yaml` and `Dockerfile` (includes Node 24, `ffmpeg`, `yt-dlp`, and caption fonts).
4. Optional for **Live YouTube Viral Radar**: add `YOUTUBE_API_KEY` (or `ONE_SECRET`) under **Environment**.
5. Click **Apply / Deploy** — your live `https://punchcut.onrender.com` URL stays online 24/7 even when your laptop is closed.

## Run Locally

```bash
./start.sh    # starts on http://localhost:4321
./status.sh   # health check
./stop.sh     # stops server
```
