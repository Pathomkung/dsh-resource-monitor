# Resource Monitor for DeepSeek Harness

**English** · [ภาษาไทย](README.th.md) ｜ [Download the plugin](https://github.com/Pathomkung/dsh-resource-monitor/releases/latest) · [MIT License](LICENSE)

Watch CPU, RAM, GPU and disk usage in the DeepSeek Harness (DSH) sidebar. Use the machine menu to switch between the computer running DSH and a Linux server over SSH.

![Resource Monitor on Windows showing the CPU and RAM graph, an RTX 4050 with dedicated VRAM, and disk usage for C:](docs/resource-monitor.png)

*Windows screenshot: CPU at 17%, RAM at 55%, and 276.2 of 456.4 GiB used on C:. The RTX 4050 reported 0% GPU activity and 0.0 of 6.0 GiB of VRAM in use.*

## Install

1. Open [Releases](https://github.com/Pathomkung/dsh-resource-monitor/releases/latest) and download `dsh-resource-monitor-<version>.zip` under **Assets**.
2. Extract the ZIP to a permanent location. In DSH, open **Plugins → Add plugin** and select the extracted `dsh-resource-monitor` folder containing `package.json`.
3. Expand the left sidebar and look for **This computer** above **More**. CPU usage appears after the second sample.

Tested with DSH `0.3.0-rc.4`. No build or dependency installation is required. DSH links to the local folder, so keep it in place after installation.

## Read the panel

| Reading | What it shows |
| --- | --- |
| CPU and RAM | The last 60 seconds. The solid line is CPU and the dashed line is RAM. Hover over RAM for used and total memory. |
| GPU and VRAM | A utilization graph and a dedicated memory bar for each NVIDIA GPU. Hover over VRAM for exact figures in MiB. |
| Disk | Used space and total capacity, not I/O speed. If multiple drives are available, click a dot below the bar or press `Tab` to focus the dots and use `←` and `→`. |

The system drive comes first. The larger dot marks the selected drive. Hover over a dot to see its drive name. The next drive slides in from the right and the previous one from the left. Switching is instant if reduced motion is enabled.

Windows shows readable local drives with assigned letters. Linux shows `/` and filesystems mounted from `/dev/`, excluding loop devices. Other platforms show only `/`.

## Monitor a Linux server

1. Save a Linux connection in **Remote SSH** (`@zhangfengshun/dsh-remote-ssh`, API version `2.4.57`).
2. Click **This computer** and select **SSH · profile name**. The chart starts fresh when you change machines so readings stay separate.
3. If sampling fails, check the connection and make sure `/proc/stat`, `/proc/meminfo`, `awk` and `df -Plk` are available on the server. Then click **Retry**. No remote monitoring agent or `sudo` is required.

The monitor starts on the DSH host. It waits about 2 seconds between local requests and 5 seconds between SSH requests. It uses the selected Remote SSH profile without collecting or storing passwords itself. Pausing, collapsing the panel or hiding the window stops new requests. A command already sent may finish.

## If GPU readings are missing

`0%` is a reported value. A dash (`—`) means no reading is available. If the driver returns no GPU data on startup, the GPU section stays hidden and the other readings still work.

- **Windows:** Check for `nvidia-smi.exe` in `%SystemRoot%\System32`. On a **local Linux host**, check `/usr/bin/nvidia-smi`.
- **Linux over SSH:** Both `nvidia-smi` and `timeout` must be on the remote account's `PATH`.
- Intel and AMD GPUs are not supported. VRAM excludes shared system memory. On laptops, polling can wake the discrete GPU.

## Tests and license

With Node.js 20 or later, run `npm test` in the plugin folder. The tests read local system counters and use sample SSH responses without contacting a remote server.

[MIT License](LICENSE) © 2026 Pathomkung
