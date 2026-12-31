#!/usr/bin/env python3
"""Replace embedded audio cover art without rewriting audio streams or tags."""

from __future__ import annotations

import base64
import json
import os
import re
import sys

from mutagen.flac import FLAC, Picture
from mutagen.id3 import APIC, ID3, ID3NoHeaderError
from mutagen.mp3 import MP3
from mutagen.mp4 import MP4, MP4Cover
from mutagen.ogg import OggPage
from mutagen.oggopus import OggOpus
from mutagen.oggvorbis import OggVorbis


def image_details(path: str) -> tuple[bytes, str, int]:
    with open(path, "rb") as handle:
        data = handle.read()
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return data, "image/png", MP4Cover.FORMAT_PNG
    return data, "image/jpeg", MP4Cover.FORMAT_JPEG


def picture_block(data: bytes, mime: str) -> Picture:
    picture = Picture()
    picture.type = 3  # front cover
    picture.mime = mime
    picture.desc = "Cover (front)"
    picture.data = data
    return picture


OGG_CLASSES = {".opus": OggOpus, ".ogg": OggVorbis, ".oga": OggVorbis}


def save_ogg(audio, media_path: str) -> None:
    """Save the tags and number every page: Mutagen keeps gaps that another program left."""
    audio.save()
    with open(media_path, "r+b") as handle:
        serial = OggPage(handle).serial
        handle.seek(0)
        OggPage.renumber(handle, serial, 0)


def replace_cover(media_path: str, cover_path: str) -> None:
    data, mime, mp4_format = image_details(cover_path)
    extension = os.path.splitext(media_path)[1].lower()

    if extension in {".m4a", ".m4b", ".m4p", ".mp4", ".m4v", ".mov"}:
        audio = MP4(media_path)
        if audio.tags is None:
            audio.add_tags()
        audio.tags["covr"] = [MP4Cover(data, imageformat=mp4_format)]
        audio.save()
        return

    if extension == ".flac":
        audio = FLAC(media_path)
        audio.clear_pictures()
        audio.add_picture(picture_block(data, mime))
        audio.save()
        return

    if extension == ".mp3":
        try:
            tags = ID3(media_path)
        except ID3NoHeaderError:
            tags = ID3()
        tags.delall("APIC")
        tags.add(APIC(encoding=3, mime=mime, type=3, desc="Cover (front)", data=data))
        tags.save(media_path, v2_version=3 if tags.version < (2, 4, 0) else 4)
        # Ensure Mutagen can still parse the audio after the in-place ID3 write.
        MP3(media_path)
        return

    if extension in OGG_CLASSES:
        audio = OGG_CLASSES[extension](media_path)
        encoded = base64.b64encode(picture_block(data, mime).write()).decode("ascii")
        audio["metadata_block_picture"] = [encoded]
        save_ogg(audio, media_path)
        return

    raise ValueError(f"Unsupported embedded-cover container: {extension or '(none)'}")


MP4_STRING_KEYS = {
    "title": "\xa9nam",
    "artist": "\xa9ART",
    "album_artist": "aART",
    "album": "\xa9alb",
    "date": "\xa9day",
    "year": "\xa9day",
    "comment": "\xa9cmt",
    "copyright": "cprt",
    "genre": "\xa9gen",
    "composer": "\xa9wrt",
    "lyrics": "\xa9lyr",
    "lyrics-eng": "\xa9lyr",
    "isrc": "----:com.apple.iTunes:ISRC",
    # ffmpeg accepts the friendly metadata names and maps them to the native
    # iTunes atoms. Mutagen requires those atoms explicitly.
    "track": "trkn",
    "disc": "disk",
}


def mp4_key(raw_key: str) -> str:
    return MP4_STRING_KEYS.get(raw_key.lower(), raw_key)


def compact_tag_key(key: str) -> str:
    lowered = key.lower()
    if lowered.startswith("----:") or lowered.startswith("txxx:"):
        lowered = lowered.rsplit(":", 1)[-1]
    return re.sub(r"[^a-z0-9]", "", lowered)


def is_release_type_key(key: str) -> bool:
    return compact_tag_key(key) in {"releasetype", "musicbrainzalbumtype"}


def release_type_values(value: str) -> list[str]:
    shielded = re.sub(r"mixtape/street", "\0", value, flags=re.IGNORECASE)
    values = []
    for part in shielded.split(";"):
        restored = part.replace("\0", "mixtape/street").strip()
        if restored:
            values.append(restored)
    return values


MULTI_VALUE_FIELD_NAMES = {
    "artists", "albumartists", "discogenius_albumartist_mbids",
    "genre", "tcon", "\xa9gen", "releasetype", "musicbrainz album type",
    "label", "publisher", "tpub", "catalognumber",
    "composer", "composersort", "lyricist", "writer", "arranger", "conductor",
    "producer", "engineer", "mixer", "djmixer", "remixer", "performer", "work",
    "director", "musicbrainz_workid", "musicbrainz_composerid",
    "musicbrainz work id", "musicbrainz composer id",
    "tcom", "text", "tsoc", "tpe3", "tpe4",
    "\xa9wrt", "\xa9wrk", "\xa9dir", "soco",
}
SLASH_LIST_FIELD_NAMES = {"genre", "tcon", "\xa9gen", "releasetype", "musicbrainz album type"}


def split_multi_value(key: str, value: str) -> list[str]:
    name = re.sub(r"^(?:txxx:|----:com\.apple\.itunes:)", "", key, flags=re.IGNORECASE).lower()
    if is_release_type_key(key):
        return release_type_values(value)
    if name in {"isrc", "musicbrainz_artistid", "musicbrainz_albumartistid", "musicbrainz artist id", "musicbrainz album artist id"}:
        return [part.strip() for part in value.split(";") if part.strip()]
    if name in MULTI_VALUE_FIELD_NAMES:
        pattern = r"\s*[;/]\s*" if name in SLASH_LIST_FIELD_NAMES else r"\s*;\s*"
        return [part.strip() for part in re.split(pattern, value) if part.strip()]
    return [value] if value else []


def mp4_value(key: str, value: str):
    if key in {"rtng", "stik"}:
        return [int(value)]
    if key in {"trkn", "disk"}:
        parts = value.split("/", 1)
        current = int(parts[0] or 0)
        total = int(parts[1] or 0) if len(parts) > 1 else 0
        return [(current, total)]
    values = split_multi_value(key, value)
    if key.startswith("----:"):
        return [part.encode("utf-8") for part in values]
    return values


def write_mp4_metadata(media_path: str, payload_path: str) -> None:
    with open(payload_path, "r", encoding="utf-8") as handle:
        payload = json.load(handle)
    audio = MP4(media_path)
    if audio.tags is None:
        audio.add_tags()
    for raw_key in payload.get("removeKeys", []):
        key = mp4_key(str(raw_key))
        if key == "----:com.apple.iTunes:ISRC":
            audio.tags.pop("isrc", None)
        audio.tags.pop(key, None)
    for raw_key, raw_value in payload.get("tags", {}).items():
        value = str(raw_value)
        if not value:
            continue
        key = mp4_key(str(raw_key))
        if key == "----:com.apple.iTunes:ISRC":
            audio.tags.pop("isrc", None)
        audio.tags[key] = mp4_value(key, value)
    audio.save()


def is_valid_vorbis_key(key: str) -> bool:
    """Vorbis comment field names: printable ASCII 0x20-0x7D except '='."""
    return bool(key) and all(" " <= char <= "}" and char != "=" for char in key)


def write_metadata(media_path: str, payload_path: str) -> None:
    extension = os.path.splitext(media_path)[1].lower()
    classes = {".flac": FLAC, **OGG_CLASSES}
    if extension not in classes:
        write_mp4_metadata(media_path, payload_path)
        return
    with open(payload_path, "r", encoding="utf-8") as handle:
        payload = json.load(handle)
    audio = classes[extension](media_path)
    for key in payload.get("removeKeys", []):
        # Removal lists are shared across formats and carry MP4/ID3 names such
        # as "\u00a9pub" or "TXXX:...". A Vorbis comment cannot contain such a
        # field, and mutagen raises ValueError for it instead of KeyError.
        if not is_valid_vorbis_key(str(key)):
            continue
        audio.pop(str(key), None)
    for key, value in payload.get("tags", {}).items():
        if not is_valid_vorbis_key(str(key)):
            raise ValueError(f"invalid Vorbis comment field name: {key!r}")
        if str(value):
            raw_key = str(key)
            values = split_multi_value(raw_key, str(value))
            audio[raw_key] = [part.strip() for part in values if part.strip()]
    if extension in OGG_CLASSES:
        save_ogg(audio, media_path)
    else:
        audio.save()
    classes[extension](media_path)


def clear_metadata(media_path: str) -> None:
    extension = os.path.splitext(media_path)[1].lower()
    if extension in OGG_CLASSES:
        audio = OGG_CLASSES[extension](media_path)
        for key in list(audio.keys()):
            if key.lower() != "metadata_block_picture":
                del audio[key]
        save_ogg(audio, media_path)
        return
    audio = MP4(media_path)
    retained_cover = list((audio.tags or {}).get("covr", []))
    if audio.tags is None:
        audio.add_tags()
    else:
        audio.tags.clear()
    if retained_cover:
        audio.tags["covr"] = retained_cover
    audio.save()


if __name__ == "__main__":
    if len(sys.argv) < 3:
        raise SystemExit("usage: mutagen-cover-bridge.py cover|metadata|clear MEDIA_PATH [INPUT]")
    command = sys.argv[1]
    if command == "cover" and len(sys.argv) == 4:
        replace_cover(sys.argv[2], sys.argv[3])
    elif command == "metadata" and len(sys.argv) == 4:
        write_metadata(sys.argv[2], sys.argv[3])
    elif command == "clear" and len(sys.argv) == 3:
        clear_metadata(sys.argv[2])
    else:
        raise SystemExit("invalid arguments")
