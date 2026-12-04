**English** | [日本語](README.ja.md)

# 7Z/CB7 Archive Handler

Lets WhiteCanvas handle 7Z and CB7 archives the same way as ZIP. The images and videos inside can be registered as individual items without extracting the archive.

## What it does

- Adds `.7z` and `.cb7` files to your library as archives
- Makes a cover thumbnail from the archive
- Lets you read the archive in the viewer without expanding it
- Virtually expands the archive: the images (`jpg` `jpeg` `png` `gif` `webp` `bmp` `tiff` `avif`) and videos (`mp4` `mov` `avi` `mkv` `webm`) inside become separate items

## How to use

- Right-click an archive and choose "Virtual expand..." to expand it.
- To expand archives automatically when they are added, turn on "Auto-expand archives" in the source settings.

## Good to know

- This extension includes an executable (`plugin.exe`) that runs as a separate process. It runs on Windows only.
- Restart WhiteCanvas after installing it. Files with these extensions are recognized from the next launch. If 7Z files already in a source don't appear, rescan the source.
- The "Virtual expand..." menu and automatic expansion come from the core ZIP/CBZ archive handler (`archive-zip`). Keep it enabled.
- Password-protected archives can't be read (entering a password is not supported). They are not treated as errors: the list shows "Password protected", and you can find them with `thumb:encrypted` in search.
- Solid archives (the 7-Zip default) can only be read by unpacking everything before a page, so the first page or a jump far ahead can take a few seconds. When you turn pages in order or thumbnails are made for a virtually expanded archive, reading continues from where the unpacking is (pages are not unpacked from the start one by one, even in archives with hundreds of pages).
- The archive file itself is left unchanged.
- This extension is bundled with WhiteCanvas as part of the Archive Pack (`archive-pack`) and is installed on the first launch. If you removed it, install it again from Browse in the Extension panel.

## Source

Start with `manifest.json` and `native/src/main.rs`.
