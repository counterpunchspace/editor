# The launcher and where fonts live

When you open Counterpunch, you start in the **launcher**. From here you can create a new font, open an existing one, or jump back to recent fonts. Every font opens in its own window while the launcher stays available beside it — press `Cmd/Ctrl+O` (**File → Open…**) in any font window to bring the launcher back.

## Four places a font can live

![The four places Counterpunch can open and save fonts: This computer, Cloud, GitHub, and Browser storage](images/font-locations.png)

- **This computer**: Font files and folders right on your hard drive. Nothing is uploaded, and saving writes straight back to disk. See [Fonts on this computer](02-local-disk-access.md).
- **Cloud**: Fonts hosted on Counterpunch’s servers so you can edit live with collaborators. See [Cloud fonts](05-cloud-fonts.md).
- **GitHub**: Fonts inside GitHub repositories — open public repos with no sign-in, and save edits back as commits or pull requests. See [GitHub repositories](06-github-repositories.md).
- **Browser storage**: Quick in-browser storage for experiments. It lives only in this browser.

## Quick tips

- **Already open**: Fonts that are currently open show an **Open** badge in the launcher — click one to bring its window to the front instead of opening a duplicate.
- **Drag and drop**: Drop any font file or folder straight onto the launcher to open it from your disk (nothing is uploaded).
- **Try it out**: Click **Open sample font** to open Fustat immediately, or **New font** to start from a blank canvas. Unsaved new fonts appear under **Unsaved** until you save or close them.

Next: [Open, save, and file formats](03-open-save-formats.md). Scripts can also access other open windows with `OtherFonts()` (see [Writing general scripts](../python/04-writing-general-scripts.md)).
