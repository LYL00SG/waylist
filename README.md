# Waylist

Plan trips with friends. Create a travel group (country, cities, dates), share its join link, and everyone adds sights and restaurants with a priority. Express + built-in SQLite (`node:sqlite`), server-rendered, no build step. Needs Node 22.13+ (24 recommended).

[Watch the 90-second demo](demo/waylist-demo.mp4) (phone layout, 9:16).

## Run locally

    npm install
    npm start

Open http://localhost:3000. On first run you are sent to `/setup` to create the admin account and the site invite code friends need to sign up at `/register`.

Without a `SETUP_TOKEN`, `/setup` only opens for a direct local request (http://localhost, no proxy or tunnel in front), so open it from the computer running the server. If the app will be reachable through a proxy, tunnel or the internet, set `SETUP_TOKEN` first (see Config). The invite code must be at least 12 characters.

## How it works
- A **group** is one trip: name, one country, an ordered list of cities, optional dates. Each city is a stop on the group page.
- Friends join with the group's **join link or code**. They need a Waylist account first (sign up with the site invite code).
- Each place has a priority (Must-do, Want, If time permits), a city from the group's list, and the usual details. Anyone in the group can mark a place visited or say "I want to go".
- Groups are private: only members and the site admin can see them.
- Edit or delete a place: its creator or the group owner. Group settings, members, join code, transfer and delete: the owner.
- Removing a city never deletes places; they move to "Other".

## Config (env vars)
- `PORT` (default 3000)
- `DATA_DIR` - where `app.db` lives (default `./data`). Back up by copying `app.db`.
- `NODE_ENV=production` - Secure cookies and proxy trust (needs HTTPS in front). The proxy should pass the original host in `X-Forwarded-Host` if it rewrites `Host`.
- `SETUP_TOKEN` - when set, first-run `/setup` asks for it in any environment. With `NODE_ENV=production` it is required: setup is refused if it is unset. Choose a long random value, enter it on the setup page, then remove it (it is ignored once an admin exists).

## Upgrading
The database upgrades itself on start. Places from the old single-list version are moved into an "Imported places" group.

## Deploy later
`docker build -t waylist .`, then run with a persistent volume at `/data`, behind HTTPS (Render/Fly.io/VPS + reverse proxy). The image sets `NODE_ENV=production`, so pass a one-time `SETUP_TOKEN` (for example `docker run -e SETUP_TOKEN=... -v waylist:/data -p 3000:3000 waylist`), open `/setup`, paste the token, create the admin, and then restart without it. SQLite needs a single instance with a persistent disk.
