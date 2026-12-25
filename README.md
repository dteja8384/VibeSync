# VibeSync — Full-Stack No-Number Messenger (with Background Push Calling)

VibeSync is a WhatsApp-style, code-first messenger where users connect, chat, and make real phone-to-phone **WebRTC Voice & Video Calls** using a permanent `VS-XXXX-XX` Unique Code—with **zero phone number verification** and **real Web Push notifications** so incoming calls arrive even when the app is closed!

## How Background Calling Works
1. **Zero Config Web Push**: `server.js` automatically generates and saves VAPID keys in `data/store.json` using `web-push`.
2. **One-Tap Setup on Each Phone**: After signing in on your phone, tap **🔔 Enable Background Call Alerts** (and optionally tap Chrome's **Add to Home Screen** to install VibeSync as an app).
3. **Call Even When App Is Closed**: When someone calls your `VS-XXXX-XX` code, the server holds the call ringing for **45 seconds** and fires a high-priority OS Push Notification with vibration and **✅ Answer** / **❌ Decline** buttons. Tapping **✅ Answer** wakes VibeSync and connects the live WebRTC voice/video call immediately!

## Run Locally
```bash
npm install
npm start
```

## Deploy Free on Render (HTTPS Required for Push + Mic + Camera)
1. Upload all files to GitHub (`package.json`, `server.js`, and `public/`).
2. In Render, deploy with **Build Command**: `npm install` and **Start Command**: `npm start`.
3. Open your live `https://...onrender.com` URL on two phones, tap **Enable Background Call Alerts** on both, and test calling even after closing the app!
