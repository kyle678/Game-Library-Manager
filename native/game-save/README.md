# Saving a whole running game

This tool writes a running game to disk, ends it, and brings it back at the
same moment later, also after a restart of the PC. It is experimental: it only
handles what the games in `src/game-saves.js` were seen to need, which is
Direct3D 11 and a 64-bit program that is started directly.

Don't use it with online games or games with anti-cheat. It doesn't touch
copy protection, and a game's files on disk are never changed.

## How it works

- `start.exe` starts the game with `layer.dll` as its first import (in memory
  only). The layer stands between the game and Windows from the first
  instruction, so it knows the game's memory, threads, handles, files, timers,
  sound and graphics objects, and keeps them at places it can use again.
- **Saving** happens when a picture is shown: all game threads are held, then
  `capture.bin` (graphics objects and their contents), `memory.bin` (memory,
  threads, handles) and `picture.bmp` are written and the process is ended. If
  the files can't be written they are removed and the game goes on.
- **Bringing back** starts the same program again, but before its own code
  runs the layer puts the memory back, makes the threads, handles and graphics
  objects anew, and lets the threads go on where they were held.
- After a restart Windows has its libraries at other addresses, so addresses
  that point into them are corrected (`moved.h`). The C library and a few
  others are loaded from copies with a fixed address instead. Those copies are
  Microsoft's files: they are made on the user's PC (`atAddress` in
  `src/game-saves.js`), and are not part of this repository or a release.

A save only works with the very same `layer.dll` (at the same path), game files
and Windows libraries. The app keeps the tool each save was made with.

| File | Contents |
| --- | --- |
| `start.cpp` | `start.exe`: starts a program with the layer, asks it to save. |
| `layer.cpp` | Records the graphics objects. |
| `layer.h` | Stands in for Windows' functions, and holds the threads. |
| `full.h` | Saves and brings back the whole program. |
| `moved.h` | Corrects addresses when Windows' libraries moved. |
| `rebuild.cpp`, `standin.cpp` | Make the graphics objects anew. |
| `early.cpp` | What runs before the program's own code. |

`npm run game-save` builds it into `build/game-save`. It needs `g++` (MSYS2's
ucrt64 one) on the path.

## Commands and settings

    start.exe <layer.dll> <folder> <program> [args]
    start.exe ask <pid>      save now and end
    start.exe here <pid>     exit code 0 if that program was started this way

| Variable | Meaning |
| --- | --- |
| `REC_FIRST=1` | Load the layer before everything else (always needed). |
| `REC_SAVE=1` | It can be saved, into `<folder>`. |
| `REC_RESTORE=1`, `REC_FROM` | Bring back the save in the folder `REC_FROM`. |
| `REC_MOVE=1` | For testing: Windows' libraries load elsewhere, as after a restart. |
| `REC_FULL=1` | For testing: writing the save fails. |

What happened is in `<folder>/rec.log`: `SAVED in`, `NOT SAVED:` or `READY after`.
The other `REC_` variables only add details to it.
