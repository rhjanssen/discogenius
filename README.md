<p align="center">
  <img src="app/public/assets/images/logo.png" alt="" width="180" />
</p>

<h1 align="center">Discogenius</h1>

<p align="center">Follow your favourite artists. Keep their music on your own server.</p>

<p align="center">
  <a href="https://github.com/rhjanssen/discogenius/releases"><img src="https://img.shields.io/github/v/release/rhjanssen/discogenius?style=flat-square" alt="Latest release" /></a>
  <a href="https://hub.docker.com/r/rhjanssen/discogenius"><img src="https://img.shields.io/docker/pulls/rhjanssen/discogenius?style=flat-square" alt="Docker pulls" /></a>
</p>

<p align="center">
  <img src=".github/discogenius-demo.webp" alt="A tour of Discogenius: Discover, the library, an artist, an album and the player" width="100%" />
</p>

If you know [Lidarr](https://lidarr.audio), you know the idea: pick the artists you like, and
their albums appear in your music folder, named and tagged. Discogenius gets them from the
streaming services you have an account with, instead of from Usenet or torrents.

## What it does

- **Follows artists.** New albums and singles are downloaded when they come out. You choose
  whether you also want live albums, remixes, compilations or music videos.
- **Keeps every song once.** A single goes when its album is there, and a greatest hits album is
  only kept for songs you have nowhere else.
- **Follows playlists**, and brings in the songs that are on them, their whole albums, or everything by their artists.
- **Helps you find music**, with playlists made from what you play and what other people listen to.
- **Looks after your files.** It names, tags and sorts them, adds covers, lyrics and ReplayGain,
  and replaces them when a better version turns up. It can take over a library you already have.
- **Plays your music** in the browser, and tells Plex or Jellyfin when something changed.

It works with TIDAL, Apple Music, Deezer and YouTube Music. SoundCloud is experimental. You need
your own account, and you get the quality that account gives you, up to hi-res and Dolby Atmos.

## Get started

You need [Docker](https://docs.docker.com/get-started/get-docker/).

1. Make a folder for Discogenius and save
   [`docker-compose.example.yml`](docker-compose.example.yml) in it as `docker-compose.yml`.
2. Open the file and change `./library` to the folder where your music should go. On Linux or a
   NAS, set `PUID` and `PGID` to the user who owns that folder. If you don't use Apple Music, remove
   the `apple-music-wrapper` part.
3. Start it:

   ```bash
   docker compose up -d
   ```

4. Open <http://localhost:3737>, connect a streaming service, and search for an artist to follow.

By default only the computer it runs on can open Discogenius. To reach it from other devices, put
this in a file named `.env` next to the compose file, and start it again:

```bash
BIND_ADDRESS=0.0.0.0
ADMIN_PASSWORD=choose-a-password
```

### Updating

```bash
docker compose pull
docker compose up -d
```

Read the [release notes](CHANGELOG.md) first. Discogenius is still changing a lot, and now and then
a version needs a new database. Your music and your logins stay, but what you follow and your
settings start again. Don't use `docker compose down -v`: that deletes the database.

### Good to know

- Put the database on an SSD if you can. A large library on a busy hard disk makes pages slow.
- With **Remove unmonitored files** on, Discogenius deletes music you no longer follow. It is off
  by default, and there is a recycle bin.

## Built with AI

Nearly all of this code is written by AI coding agents. I decide what gets built, try it on my own
library, and have them test and review each other's work. There are over four thousand automated
tests, but no team of developers has read every line. Expect bugs, and keep a backup of music you
can't get again.

## Where the data comes from

Artists, albums and songs come from [MusicBrainz](https://musicbrainz.org), and covers from the
[Cover Art Archive](https://coverartarchive.org) or your streaming service. Popularity and
suggestions come from [ListenBrainz](https://listenbrainz.org), and missing lyrics from
[LRCLIB](https://lrclib.net). Downloads use [tiddl](https://github.com/oskvr37/tiddl),
[streamrip](https://github.com/nathom/streamrip),
[apple-music-downloader](https://github.com/zhaarey/apple-music-downloader) and
[yt-dlp](https://github.com/yt-dlp/yt-dlp). Lidarr, Aurral, Jellyfin and MusicBrainz Picard were
the examples for much of the design.

Discogenius is not connected to any of these projects or to the streaming services. Downloading may
be against the terms of your service; that is your own responsibility. Don't share what you
download, and buy a record or a concert ticket now and then.

## Help and development

Found a bug or missing something? [Open an issue](https://github.com/rhjanssen/discogenius/issues).

To work on the code you need Node.js 22 and Yarn 1.22. `yarn install` and `yarn dev` start it, and
`yarn ci` runs every check. The [documentation](docs/README.md) explains how it is put together, and
[AGENTS.md](AGENTS.md) has the rules for people and agents.
