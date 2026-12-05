# Myanmar AI Video Studio

Professional AI Video Creator Dashboard + Node.js / Express Backend Server (FFmpeg & Docker Ready).

## Local Run
```bash
npm install
cp .env.example .env
npm start
```

## Docker Run (with FFmpeg)
```bash
docker build -t mm-ai-video-studio .
docker run -d --name mm-studio -p 4000:4000 --env-file .env --restart unless-stopped mm-ai-video-studio
```

## Online Hosting (Render / Railway / VPS)
1. Push this repository to GitHub.
2. Connect the GitHub repo in Render (Docker Web Service) or Railway.
3. Set Health Check Path to `/api/v1/health`.
4. Add `GEMINI_API_KEY` securely in your Hosting Dashboard Environment Variables.
