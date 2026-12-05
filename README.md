# Longform: YouTube without Shorts, on your iPhone

Longform is a small web app that you add to your iPhone home screen. It shows your subscriptions and YouTube search, and it hides every video that is 5 minutes long or shorter, including all Shorts. Videos play inside the app.

Setup takes about 15 minutes and is free. It has three parts: put the app online, get a YouTube API key, and add the app to your home screen.

---

## 1. Put the app online (GitHub Pages, free)

1. Create a free account at github.com if you don't already have one.
2. Click **+ → New repository**. Name it `longform`, make it **Public**, and click **Create repository**.
   (Public is fine: the code contains no keys. Your API key is typed into the app and stays on your phone.)
3. On the new repo page, click **uploading an existing file**. Drag in **everything inside this folder**, including the `icons` folder, and click **Commit changes**.
4. Go to **Settings → Pages**. Under *Build and deployment*, set Source to **Deploy from a branch**, then choose branch **main** and folder **/ (root)**, and click **Save**.
5. After a minute or two your app is live at:
   `https://YOUR-GITHUB-USERNAME.github.io/longform/`

You'll need this address in the next step.

## 2. Get a YouTube API key (free)

1. Go to **console.cloud.google.com** and sign in with any Google account.
2. Create a project: use the project picker at the top, click **New project**, name it `Longform`, and click **Create**. Make sure it's selected afterwards.
3. Go to **APIs & Services → Library**, search for **YouTube Data API v3**, and click **Enable**.
4. Go to **APIs & Services → Credentials → Create credentials → API key**. Copy the key (it starts with `AIza`).
5. Click the key to edit it, then:
   - **Application restrictions → Websites**: add `https://YOUR-GITHUB-USERNAME.github.io/*`
   - **API restrictions → Restrict key**: choose **YouTube Data API v3**
   - Click **Save**.

   These restrictions make the key useless to anyone else, even if they find it.

## 3. Add it to your iPhone

1. Open your app's address in **Safari** on your iPhone (it has to be Safari).
2. Tap **Share → Add to Home Screen → Add**.
3. Open **Longform** from your home screen. It starts on Settings: paste your API key and tap **Save**. A message should confirm that the key works.

**Important:** the home-screen app keeps its own storage, separate from Safari. Always do your setup inside the home-screen app, not in a Safari tab.

## 4. Add your channels

You have three options. Use whichever is easiest.

**A. Google Takeout (no extra setup)**
1. Go to takeout.google.com. Click **Deselect all**, then tick only **YouTube and YouTube Music**.
2. Click **All YouTube data included**, keep only **subscriptions**, and export.
3. Download the zip. Inside it you'll find `subscriptions.csv`. On iPhone, save that file to Files.
4. In Longform, go to **Channels → Import file** and pick `subscriptions.csv`.

**B. Add channels one at a time**
Go to **Channels → Add a channel** and paste a channel link or an `@handle`.

**C. "Import from my YouTube account" (optional, more setup)**
This button needs an OAuth client ID:
1. In Google Cloud, go to **APIs & Services → OAuth consent screen** (also called *Google Auth Platform*).
   - Fill in an app name (`Longform`) and your email.
   - Choose audience **External**.
   - Under **Audience → Test users**, add your own Google account.
2. Go to **Clients** (or **Credentials**) → **Create client** → **Web application**, then:
   - **Authorized JavaScript origins**: `https://YOUR-GITHUB-USERNAME.github.io`
   - **Authorized redirect URIs**: `https://YOUR-GITHUB-USERNAME.github.io/longform/`
     (Settings in the app shows this exact address; it must match, including the trailing `/`.)
3. Paste the client ID into **Settings** in the app.
4. Tap **Channels → Import from my YouTube account**. Google will warn that the app isn't verified, because it's your own private app. Tap **Continue**.

If the sign-in doesn't come back to the home-screen app, do the import once in Safari instead. Then tap **Back up** on the Channels page, save the file, and use **Import file** in the home-screen app.

---

## Good to know

- **Filter:** By default the app shows videos longer than 5:00, so a video that is exactly 5:00 is hidden. You can change this in Settings, but never below 3 minutes, because Shorts can be up to 3 minutes long. Live streams and upcoming premieres are hidden too.
- **Quota:** Your free key gets 10,000 units a day plus about 100 searches a day. Refreshing a feed of 100 channels uses roughly 130 units, so you can refresh dozens of times a day. Search is the limited part, and the Search page shows how many searches you've used. Limits reset at midnight Pacific time (9am in Paris).
- **Playback:** Videos use YouTube's official embedded player. The player isn't signed in to your account, so Premium doesn't apply there: you may see ads, and there's no background play. Each video also has an **Open in YouTube** button, which uses your Premium account.
- **Blocked videos:** A few uploaders block their videos from playing outside YouTube. For those, the app shows a **Watch on YouTube** button instead.
- **Watched:** Any video you open is marked as watched. Use **Hide watched** on the feed to keep it clean.
- **Privacy:** Everything (key, channels, watch history) is stored only on your phone. The app talks only to Google's servers.
- **Updating the app:** Upload the changed files to the same GitHub repo. Your phone picks up the new version the next time you open the app; if it doesn't, close the app fully and reopen it.
