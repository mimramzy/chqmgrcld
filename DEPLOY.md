# Deploy Cheque Manager (free: GitHub + Neon + Vercel)

## 1. Database (Neon)
1. Sign up at neon.tech and create a project.
2. Open **SQL Editor**, paste the whole of `db/schema.sql`, click **Run**.
3. On the project dashboard click **Connect**, copy the connection string (starts with `postgresql://`). Keep it private.

## 2. Secret key
Make a random text of 32+ characters (a password generator works). This is your `AUTH_SECRET`.

## 3. GitHub
1. Create a new **private** repository on github.com.
2. Click **uploading an existing file**, drag in everything from this folder (not `node_modules` or `.next`), then **Commit changes**.

## 4. Vercel
1. At vercel.com choose **Add New → Project** and import the repository.
2. Under **Environment Variables** add `DATABASE_URL` (Neon string) and `AUTH_SECRET`.
3. Click **Deploy**. You get a link like `https://your-app.vercel.app`.

## 5. Use it on a phone
1. Open the link, tap **New company? Register**, choose your currency.
2. Android Chrome: menu → **Install app**. iPhone Safari: Share → **Add to Home Screen**.
3. Open the app once online, then try airplane mode: add cheques and change status. Turn internet back on and they sync.

## Limits of this first version
- Not yet built: bank accounts, photos/OCR, reminders, inviting team members, the change-currency screen (the database function exists), reports/export.
- Neon free databases sleep when idle, so the first request after a pause can take a few seconds.
- The schema and API have not been run against a live database yet, so expect to fix small problems on first deploy.
