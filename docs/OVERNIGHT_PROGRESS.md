# Overnight progress (toward 2.34.0)

Work after the live check of 2.33.0 on 23 December 2026 (#357, #358, #359). The list for 2.33.0 is in
the git history of this file.

| Unit | PR |
|---|---|
| Artist and album pages only read; unknown albums are stored first | #360 |
| Files follow curation: replaced editions leave, better copies move | #361 |
| Library clean-up works after a normal scan and says what is missing | #362 |
| A cover is fetched the first time something shows it | #363 |
| A source for one track without reading them all; Missing without the queue | #364 |
| UltraBlur on every page, sign-in trouble in the app bar | #365 |
| Album, artist and list pages say what matters once | #366 |
| Settings: one subject per page, the same rows everywhere | #367 |
| Preview of "Remove unmonitored files" | #368 |
| Media servers: a folder per library, every file change reported from one place | #369 |
| Which albums with other artists come along; Queue, History and Discover tidied | #371 |
| Design decisions of this round, Sonarr as reference | #372 |
| Only the acquisition plan that runs is stored | #373 |
| System status: what needs you first | #374 |
| Curation on a real catalog: one album once, wanted before the first login | #375 |
| Large artists: a page of 9 MB becomes 0.4 MB | #376 |
| Artist page opens with the photo; notice when no service is connected | #377 |
| The app says "service"; loose ends in lists and settings | #378 |

## Findings

- **Real catalog data shows what synthetic data hides.** Bastille, Bakermat, Afrojack, Dire Straits and
  Beethoven were imported from the online catalog (metadata only). Every pressing of an album has its own
  recordings, a few seconds longer or shorter, so one album was wanted two or three times. Dire Straits
  went from 51 to 39 wanted editions, Bastille from 67 to 66.
- **The acquisition-plan model stays** (ADR-16 in `PRODUCT_VISION.md`): what you want follows from
  MusicBrainz and the settings, where to get it from what a service offers. Storing every alternative
  was the part that was too much.
- Curation and the clean-up each had their own idea of "the same music". There is one now, so a file is
  only deleted when curation would also not want it.
- With no service connected, "skips releases that none of your services has" skipped everything. It now
  waits until a service has been asked.
- "Connected" counted YouTube Music, which needs no login, so the notice never appeared.
- A page of an artist the database does not know takes 0.5 s, an album 0.2 s, the second time 0.02 s
  (real catalog, this machine).
- Refreshing Beethoven (5,819 albums) took 6.5 minutes. The event loop never stalled longer than 35 ms.
  The write-ahead log grew to 472 MB during it and was emptied after.
- An upgrade was tried with a database that 2.33.0 itself filled from the catalog: same schema as a new
  installation, healthy, no errors.

## Next steps

1. Tag 2.34.0 (Robert), after looking at Settings > Monitoring > Show what would be removed.
2. After it is live: the list in `HANDOFF.md`.
3. Music videos in Plex: refresh the artist after a new video (ADR-6). Needs a real server.
4. The name of a task stands in four places (`command-registry.ts`, `scheduler.ts`, `command-history.ts`,
   `activityUtils.ts`), and they differ ("Download Missing" and "Queue Downloads"). Send the name of the
   registry with each command and delete the other three.
5. The write-ahead log during one very large refresh; curating Beethoven takes 17 seconds in a worker.
