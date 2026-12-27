# Class Alarm (merged version)

Alarm and schedule app for online classes on Google Meet. Add your classes with Meet links, switch on a day, and an alarm rings at each class. Join or Dismiss opens the Meet link.

## Files
- `index.html` page structure (Home, Schedule, Settings, class editor, alarm screen, onboarding)
- `styles.css` all styling (light, dark, auto)
- `app.js` logic: schedule, alarm engine, settings, backup, optional cloud sync
- `i18n.js` English and Filipino text
- `audio.js` the four synthesized alarm sounds (no mp3 files)
- `sw.js`, `manifest.json`, `icons/icon.svg` installable PWA and offline cache

## Run in VS Code
1. Open this folder in VS Code.
2. Install the Live Server extension, right-click `index.html`, choose "Open with Live Server".
   (Or run `python3 -m http.server 8000` here and open http://localhost:8000.)
   Use http://localhost, not a double-clicked file, so the service worker and notifications work.
3. Tap "Start Today's Alarms" once so the browser allows sound.

## Quick test
- Settings > "Preview full alarm" shows the alarm screen.
- Or add a class for today that starts in 2 minutes, switch today on, and wait.

## Custom alarm sound
Settings > Alarm sound > Choose file. Pick an MP3, WAV, OGG or M4A (up to 10 MB). It is stored in this browser (IndexedDB), not synced, and can also be chosen per class in the class editor. If the file is missing or the browser blocks it, the Classic Chime plays instead.

## Notes
- Data is saved in the browser (localStorage). Old `classAlarm_v1` data is converted automatically on first load.
- Keep the tab open: a web page cannot ring when the browser is closed.
- Cloud sync only activates when the page runs inside Claude with a signed-in viewer. Locally it stays "Local only".
- The service worker is network-first, so your edits show up on a normal reload.

## Upload your schedule (automatic add)

Tap **Add class** and choose **Upload my schedule**. Pick a photo/screenshot, PDF, Excel, CSV or text file.
The app reads it and shows every class in a review screen. You can fix the subject, days, times and Meet link,
untick rows, or set one Meet link for all. Nothing is saved until you press **Add classes**.

- Best results: a clear screenshot or PDF/Excel file with days across the top and times down the side (or one class per line).
- Reading is best-effort. Always double-check the result against your original schedule.
- Blurry, tilted or dark photos can fail or produce wrong rows. Use a screenshot instead.
- Photos use Tesseract.js, PDFs use pdf.js and Excel uses SheetJS, all loaded from a CDN on first use, so internet is needed for upload.
