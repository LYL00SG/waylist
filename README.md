# Waylist

Plan trips with friends. Create a travel group (country, cities, dates), share its join link, and everyone adds sights and restaurants with a priority. Express + built-in SQLite (`node:sqlite`), server-rendered, no build step. Needs Node 22.5+ (24 recommended).

[Watch the 90-second demo](demo/waylist-demo.mp4) (phone layout, 9:16).

## Run locally

    npm install
    npm start

Open http://localhost:3000. On first run you are sent to `/setup` to create the admin account and the site invite code friends need to sign up at `/register`.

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
- `NODE_ENV=production` - Secure cookies and proxy trust (needs HTTPS in front).

## Upgrading
The database upgrades itself on start (schema version 2). Places from the old single-list version are moved into an "Imported places" group.

## Deploy later
`docker build -t waylist .`, then run with a persistent volume at `/data`, behind HTTPS (Render/Fly.io/VPS + reverse proxy). SQLite needs a single instance with a persistent disk.
