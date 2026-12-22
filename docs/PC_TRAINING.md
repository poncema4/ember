# Building Ember on a Windows PC with an NVIDIA GPU

One double-click builds a complete Ember model on a gaming PC: it downloads the data and the base model, trains, packages the model for Ollama, scores it against the plain base model and puts the result in the `output` folder inside the repo folder. It can then upload the model to this repository's GitHub Releases, so another computer can download and use it.

## What you need

- Windows 10 or 11 with an NVIDIA graphics card (6 GB or more for Ember Mini, 8 GB for Ember and Ember Pro, 12 GB for Ember Max; Ember Pro trains with a 4-bit base on a card under 12 GB) and a current NVIDIA driver (NVIDIA App, or https://www.nvidia.com/Download/index.aspx). The driver is the one thing the script cannot install for you.
- A free GitHub account. Part of the training data (real MCP tool descriptions) is read through GitHub, so the script asks you to sign in once in your browser.
- Free disk space, checked by the script before it starts: 15 GB for Ember Mini, 30 GB for Ember, 60 GB for Ember Pro, 110 GB for Ember Max, plus about 8 GB once for the data and the Python packages.

Everything else is installed by the script itself. On the first run it checks for **Python 3.12, git, the GitHub CLI and Ollama**, lists whatever is missing, asks once ("Install them now? [y/N]") and installs them with **winget**, the installer built into Windows. Later runs, for any size, find them already installed and skip this step. (Without winget, the script prints the download link for each missing tool instead.)

## Step by step

1. On https://github.com/poncema4/ember click **Code > Download ZIP**.
2. Right-click the ZIP, choose **Properties**, tick **Unblock** and click OK. (This stops Windows from asking about every script inside.)
3. Extract the ZIP to a folder with plenty of space that is **not inside OneDrive**, for example `D:\ember` or `C:\ember`. (The build writes tens of GB; OneDrive would try to upload all of it. The script warns if it finds itself in a OneDrive folder.)
4. Open the `pc` folder and double-click the size you want:

| File | Builds | Based on |
|---|---|---|
| `Ember.cmd` | `ember` | Qwen3.5 2B |
| `Ember-Pro.cmd` | `ember-pro` | Qwen3.5 4B |
| `Ember-Max.cmd` | `ember-max` | Qwen3.5 9B |

If Windows shows "Windows protected your PC", click **More info > Run anyway**.

Ember Mini (Qwen3.5 0.8B) has no shortcut file; open the `pc` folder, click the address bar, type `powershell`, press Enter and run `powershell -ExecutionPolicy Bypass -File .\setup-and-run.ps1 -Size mini`.

5. The first time, the script lists the tools it is about to install and asks **Install them now? [y/N]**: answer **y**. Windows may show a few installer windows or ask for permission; allow them.
6. If you are not signed in to GitHub yet, the script asks once (y opens the browser; sign in and come back). Then leave it running.
7. When it finishes, the output folder opens by itself, and the script asks whether to upload the model to GitHub Releases (y or N).

One build at a time: the GPU's memory is shared, so run the sizes one after another (for example `Ember.cmd`, then `Ember-Pro.cmd` when it has finished). The tools, the Python packages and the data from the first build are reused by every later build. A second build started while one is running stops right away with the message "Another Ember build is already running on this computer" (the lock is per user, so it also covers a second extracted copy of the repo, and it is released the moment the running build ends, even after a crash).

## Freeing the disk space

Everything a build downloads or writes stays inside the Ember folder (`data`, `models`, `output`, `.venv-pc`), apart from the pip and Hugging Face download caches in your user folder and the models Ollama keeps. Two files in the `pc` folder give that space back. Both check each built model against the repository's GitHub Releases first, name any model that is not uploaded yet and ask before removing it (run that size's `.cmd` again and answer **y** at the end to upload it; the build is not repeated). Both refuse to run while a build is in progress.

**`Clean-Up-Between-Sizes.cmd`, after a size is uploaded and before the next one.** One question, **Free about N GB now? [y/N]**, then it removes everything the next size does not reuse: the finished build's models and output folder (base model download, trained copies, GGUF, upload parts), the download caches (the same list as below), and the finished sizes' models in Ollama (`ember-mini`, `ember`, `ember-pro`, `ember-max`, and the plain `qwen3.5:0.8b`, `2b`, `4b`, `9b` pulled only to score Ember against). The training data and the Python packages stay, so the next size starts without downloading them again. The same file works after any size.

**`Clean-Up-Everything.cmd`, once, after the last size is uploaded.** One question, then it removes everything Ember put on the PC: the models, output, training data and Python packages, the download caches (pip, the Qwen3.5 and hub-kernel Hugging Face entries and their lock folders, Hugging Face's Xet chunk cache, PyTorch's compile scratch and winget's installer downloads in Temp), Ember's folder in `%LOCALAPPDATA%` (its lock and any models the terminal downloaded), the terminal's saved API keys (`%APPDATA%\ember\keys.env`, and that folder when nothing else is in it), the Ember and plain Qwen3.5 models in Ollama, and the downloaded `ember-main*.zip` files in your Downloads folder. It then offers to delete the Ember folder itself, and the outer `ember-main` folder the ZIP created when nothing else is in it; both disappear a few seconds after the window closes. Other Hugging Face downloads, other Ollama models, other files in Downloads, and Python, git, the GitHub CLI and Ollama themselves stay.

The models remain downloadable from the repository's Releases page.

## Quick and full builds

A double-click runs the **quick** build. For the **full** build: open the `pc` folder, click the address bar, type `powershell` and press Enter, then run the file with `-Full` after it, for example `.\Ember-Pro.cmd -Full` (PowerShell needs the `.\` in front).

| Size | Mode | Pre-training text | Fine-tuning examples (at most per job) | Epochs | Model file | Trains with |
|---|---|---|---|---|---|---|
| Mini | quick | 2 M tokens | 400 | 3 | Q8_0 | bf16 LoRA |
| Ember | quick | 10 M tokens | 600 | 2 | Q8_0 | bf16 LoRA |
| Pro | quick | 10 M tokens | 800 | 2 | Q4_K_M | bf16 LoRA |
| Max | quick | 10 M tokens | 1,000 | 1 | Q4_K_M | 4-bit base (QLoRA) |
| Mini | full | whole corpus (about 72 M tokens) | 1,000 | 4 | Q8_0 | bf16 LoRA |
| Ember | full | whole corpus | 1,400 | 3 | Q8_0 | bf16 LoRA |
| Pro | full | whole corpus | 1,800 | 3 | Q4_K_M | bf16 LoRA |
| Max | full | whole corpus | 1,800 | 2 | Q4_K_M | 4-bit base (QLoRA) |

The pre-training text is a random slice of the security corpus (picked the same way every time), so a quick build sees a mix of CVE records, GitHub advisories and MITRE CWE, CAPEC and ATT&CK entries. Fine-tuning examples are balanced between safe and unsafe answers in each job, and larger sizes get more of them.

Ember Max uses a 4-bit base (QLoRA) so that a 9B model fits in 16 GB of GPU memory: the frozen base weights are stored in 4 bits and only the small LoRA weights are trained in full precision. Ember Pro switches to the same method by itself on a card with less than 12 GB.

## How long it takes

Measured on an RTX 5070 Ti 16 GB, Ryzen 9 9950X3D and 32 GB of RAM (quick builds of the published releases; the times come from each release's training logs or report):

| Size | Pre-training (10 M tokens) | Speed | Fine-tune | Whole build, data already downloaded |
|---|---|---|---|---|
| Ember | 1 h 13 min | about 2,270 tokens/s | 14 min | not recorded |
| Pro | 2 h 43 min | about 1,020 tokens/s | 24 min | not recorded |
| Max | 3 h 43 min | about 740 tokens/s | 17 min (1 epoch) | 4 h 18 min |

Every size trained faster than the estimate below (Max about 3.7 times faster than the 200 tokens per second assumed), so treat the estimates as an upper bound. Ember Mini was built on a laptop CPU, not on the PC.

Estimates for the same PC, made before any build ran, including the full builds that have not been run:

| Size | Mode | Pre-training | Fine-tune | Whole build, data already downloaded | First build on the PC (adds setup and data) |
|---|---|---|---|---|---|
| Mini | quick | 13 min | 25 min | 53 min | 2 h 48 min |
| Ember | quick | 1 h 51 min | 40 min | 2 h 54 min | 4 h 49 min |
| Pro | quick | 3 h 58 min | 1 h 37 min | 6 h 13 min | 8 h 08 min |
| Max | quick | 13 h 53 min | 2 h 52 min | 17 h 54 min | 19 h 49 min |
| Mini | full | 7 h 57 min | 69 min | 9 h 21 min | 11 h 16 min |
| Ember | full | 13 h 15 min | 1 h 42 min | 15 h 22 min | 17 h 17 min |
| Pro | full | 28 h 24 min | 4 h 05 min | 33 h 08 min | 35 h 03 min |
| Max | full | 99 h 26 min | 8 h 32 min | 109 h 07 min | 111 h 02 min |

The data and the Python packages are downloaded once and shared by every size, so only the first build pays for them. The whole-build column also includes downloading the base model, packaging and scoring.

The estimates come from these assumptions:

- **Pre-training speed:** about 6 floating-point operations per model parameter per token (a forward pass, the forward pass again for gradient checkpointing, and a backward pass through the frozen weights). The card is assumed to sustain about 20 TFLOPS in bfloat16 for Ember and Ember Pro, which is a modest share of what it can do at peak, because Qwen3.5's linear-attention layers run on PyTorch's plain implementation here (the fused kernels are not installed). Smaller matrices use the card less well (about 13 TFLOPS for Mini), and the 4-bit base costs extra work to unpack (about 12 TFLOPS for Max). With the full checkpoint sizes (0.87, 2.27, 4.66 and 9.65 billion parameters) that gives about 2,500, 1,500, 700 and 200 tokens per second.
- **Fine-tuning speed:** one example (about 500 tokens) per pass, which uses the card about a third as well: 800, 500, 250 and 80 tokens per second.
- **Data, first build only:** about 1 h 45 min (NVD's public rate limit makes its 450,000 CVE records take about an hour; GitHub advisories, the other sources, license look-ups and building the corpus take the rest).
- **Downloads** at about 40 MB/s; **scoring** the 333 held-out test examples with both models through Ollama.

The build prints the real speed in tokens per second and the time left while it trains, so after the first few minutes you know the actual figure.

## What it prints

Plain progress lines, for example:

```
Building ember-pro (pro, quick) from Qwen/Qwen3.5-4B
  pre-training 10 M tokens, fine-tune 1456 examples x 2 epoch(s), GGUF Q4_K_M
  estimated time on an RTX 5070 Ti: about 6 h 13 min (real progress and ETA are printed below)
[1/10] check  - 0 s elapsed
  GPU: NVIDIA GeForce RTX 5070 Ti, 15.9 GB, PyTorch 2.16.0 CUDA 13.4
[4/10] pretrain (about 3 h 58 min)  - 9 min elapsed
step 120/610  loss 1.8421  712 tokens/s  ETA 3 h 07 min
checkpoint saved at step 200 (safe to stop now; rerun to continue)
```

The ten stages are: check the computer, data, base model, continued pre-training, fine-tuning set, fine-tune, llama.cpp tools, packaging, scoring, output.

## Stopping and starting again

Close the window or press Ctrl+C at any time. Double-click the same file again and it continues: finished stages are skipped, downloads resume, and pre-training continues from its last checkpoint (saved every 100 steps and at least every 15 minutes). The Python environment (`.venv-pc` in the repo folder) is created once and reused. The fine-tune stage, which is much shorter, starts over if it was interrupted.

## Where the output lands

`output\<size>\` inside the repo folder, for example `D:\ember\output\pro\`. It opens by itself at the end. It is kept out of git and away from the Desktop, which OneDrive often syncs.

| File | What it is |
|---|---|
| `ember-pro.Q4_K_M.gguf` | The model |
| `Modelfile` | Ollama's recipe for it: chat format, temperature 0 and Ember's system prompt |
| `report.md` | The scores next to the plain base model, and a training summary |
| `scores.json` | The same scores as data |
| `pretrain_log.jsonl`, `finetune_log.jsonl` | Training and validation loss, step by step |
| `build.log` | Everything the build printed |

If Ollama is installed, the model is also added to it: `ollama run ember-pro --think=false`. (`--think=false` matters: Ember is trained to answer directly, and with thinking on, which is the `ollama run` default for Qwen3.5 models, it can reason in circles without answering. The agent turns thinking off by itself in Quick mode.)

Working files stay in the repo folder: the data in `data\`, the downloaded base model, checkpoints and intermediate files in `models\`. They are never uploaded.

## How the scores are made

Ember and the plain base model from Ollama's library (for example `qwen3.5:4b` for Ember Pro) answer the same held-out test examples, which are never used in training: every `data\splits\test.<source>.jsonl` file, both jobs. The report shows, for each job, valid JSON, the right safe/unsafe call, recall, precision and the right category, for both models side by side, and says plainly whether the new model makes the right safe/unsafe call more often than the plain base model. What the scores mean: [EVALUATION.md](EVALUATION.md).

The labelled data sources are pinned to exact versions (`llm/ember/data_pins.json`), so every computer rebuilds the same splits. To be certain the test set is identical to another computer's, copy its `data\splits` folder into the PC's `data\` folder before the first build; the build then uses it as it is.

## Uploading to GitHub Releases

When the build is done the script says that the repository is public, so an uploaded model file can be downloaded by anyone, and asks `Upload the model to the public GitHub Releases of poncema4/ember so your laptop can download it? [y/N]`. Only `y` uploads.

- If you are not signed in to GitHub yet, the GitHub CLI opens the browser to sign in. Nothing is stored in the scripts.
- GitHub release files must be under 2 GB, so a larger model is cut into parts (`.part001`, `.part002`, ...). A `manifest.json` lists the SHA-256 checksum of every part and of the whole file.
- The release is named after the model and the date, for example `ember-pro-20261221`, and carries the parts, the manifest, the Modelfile, the report and the scores.
- A new release is first created as a draft. Once every file is up, the script checks each file's size on GitHub and only then publishes the release, so another computer never sees a half-uploaded model.
- Running it again on the same day replaces the files of that release and checks them again; the build itself is not repeated. A rerun only to upload does not need the free disk space again.

## Getting the model onto another computer

From the `llm` folder on the other computer (with the Python setup from [llm/README.md](../llm/README.md#setup)):

```
.venv\Scripts\python.exe -m ember.fetch_release --size pro
```

It finds the newest `ember-pro-YYYYMMDD` release, downloads the parts into `models\release\<tag>\`, checks every part and the joined file against the manifest's SHA-256 checksums, and runs `ollama create ember-pro` with the included Modelfile. A download that stops can be run again: parts that are already complete and correct are kept. Use `--tag ember-pro-20261221` for a specific release, or `--no-create` to download and check only. No GitHub account is needed for this.

The Ember agent then lists `ember-pro` as installed (`npm run dev -- --setup`, or `/model` inside the agent).

## When something goes wrong

Every stop prints a plain message saying what to do (a network problem says so; run the same file again to resume), and the full log, including technical details, is in `output\<size>\build.log`. The common ones:

| Message | What to do |
|---|---|
| No NVIDIA graphics card driver found | Install the NVIDIA driver, restart, run again |
| 4-bit training does not work on this GPU setup | Shown in the first minute of a Max build (and any 4-bit build), before the large download, when bitsandbytes cannot run a 4-bit layer on the GPU. Update the NVIDIA driver, restart and run again |
| Pre-training is much slower than the estimate (Pro) | Pro uses most of the 16 GB of GPU memory; when it overflows, Windows moves part of it to system memory and training slows down instead of crashing. Close games, browsers with many tabs and other GPU-heavy apps, then run again (finished stages are kept) |
| PyTorch cannot see the GPU | Update the NVIDIA driver and restart; if it still fails, delete `.venv-pc` and run again |
| Python 3.12 or 3.13 is not installed / git is not installed | Install it from the link shown, run again |
| The GitHub CLI (gh) is needed / GitHub sign-in is needed | Install gh, or run `gh auth login`, then run again |
| The download of Qwen/... is incomplete | Run again: the download continues |
| needs about N GB of free disk space | Free up space or extract the ZIP to a bigger drive |
| Ollama is not installed or not running | Install or start Ollama, run again: only packaging and scoring are redone |
