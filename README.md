# VibeSync — Full-Stack No-Number Messenger

VibeSync is a WhatsApp-inspired, code-first messenger where users connect, chat, and make real phone-to-phone **WebRTC Voice & Video Calls** using a permanent `VS-XXXX-XX` Unique Code—with **zero phone number verification** and **zero SQL setup**.

## Included Features
- **Permanent Unique Code Auth** (`VS-XXXX-XX`, salted `scrypt` password hashing, Remember Login, persistent `data/store.json`)
- **Real Phone-to-Phone WebRTC Voice & Video Calling** (loud incoming ringtone melody + phone vibration + loud outgoing ringback tone + Accept/Decline popup + dedicated echo-cancelled audio stream + camera flip + speaker toggle)
- **Beyond-WhatsApp Collaborative Tools inside every chat**:
  - 10-second Self-Destructing Messages (synced across devices) & Tap-to-Reveal Secret Blur Messages
  - 1-Tap Message Translation (EN ↔ తెలుగు)
  - Real-time synced **Live Sheet** (`=SUM`, `=AVG`, `=MAX`, `=MIN`, `=COUNT` + Chart.js + CSV export)
  - Real-time synced **Collaborative Whiteboard** (touch + mouse drawing + PNG save)
  - Real-time synced **Kanban Task Board** & **Shared Notes**
- **Phone & PC Responsive + Installable PWA** (`manifest.json` + `sw.js` + System Notifications)

## Run Locally
```bash
npm install
npm start
```
Open `http://localhost:3000` in your browser.

## Deploy Free on Render (HTTPS Required for Phone Mic & Camera)
1. Upload this folder to a GitHub repository.
2. In [Render](https://render.com), click **New → Web Service** and connect your repo.
3. Set **Build Command**: `npm install` and **Start Command**: `npm start`.
4. Open your live `https://...onrender.com` URL on two phones (tap **Add to Home Screen** in Chrome to install as an app!), create two accounts, paste each other's `VS-XXXX-XX` code, and start live chatting and calling!
