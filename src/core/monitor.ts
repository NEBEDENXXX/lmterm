import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface MemoryInfo {
  totalBytes: number;
  availableBytes: number;
  usedBytes: number;
}

export interface GpuInfo {
  name: string;
  vramTotalBytes: number | null;
  vramUsedBytes: number | null;
  utilizationPercent: number | null;
  temperatureC: number | null;
  source: "nvidia-smi" | "sysfs";
}

export interface SystemSnapshot {
  timestamp: number;
  cpuPercent: number | null;
  memory: MemoryInfo | null;
  gpus: GpuInfo[];
  ownRssBytes: number;
  loadAverage: [number, number, number] | null;
}

export interface CpuTimes {
  idle: number;
  total: number;
}

export function parseMeminfo(text: string): MemoryInfo | null {
  const values = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\w+):\s+(\d+)\s+kB/i.exec(line.trim());
    if (m) values.set(m[1]!, Number(m[2]));
  }
  const totalKb = values.get("MemTotal");
  if (totalKb === undefined) return null;
  const availableKb = values.get("MemAvailable") ?? values.get("MemFree") ?? 0;
  const totalBytes = totalKb * 1024;
  const availableBytes = Math.min(totalBytes, availableKb * 1024);
  return { totalBytes, availableBytes, usedBytes: Math.max(0, totalBytes - availableBytes) };
}

export function parseProcStatCpu(text: string): CpuTimes | null {
  const line = text.split(/\r?\n/).find((l) => l.startsWith("cpu "));
  if (!line) return null;
  const parts = line.trim().split(/\s+/).slice(1).map(Number);
  if (parts.length < 4 || parts.some((n) => !Number.isFinite(n))) return null;
  const idle = (parts[3] ?? 0) + (parts[4] ?? 0);
  const total = parts.reduce((a, b) => a + b, 0);
  return { idle, total };
}

export function cpuPercentBetween(prev: CpuTimes, next: CpuTimes): number | null {
  const totalDelta = next.total - prev.total;
  const idleDelta = next.idle - prev.idle;
  if (totalDelta <= 0) return null;
  const busy = totalDelta - idleDelta;
  return Math.max(0, Math.min(100, (busy / totalDelta) * 100));
}

const MIB = 1024 * 1024;

export function parseNvidiaSmiCsv(text: string): GpuInfo[] {
  const gpus: GpuInfo[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /not supported|n\/a/i.test(trimmed) && trimmed.split(",").length < 3) continue;
    const cols = trimmed.split(",").map((c) => c.trim());
    if (cols.length < 5) continue;
    const name = cols[0]!;
    const totalMiB = Number(cols[1]);
    const usedMiB = Number(cols[2]);
    const util = Number(cols[3]);
    const temp = Number(cols[4]);
    gpus.push({
      name,
      vramTotalBytes: Number.isFinite(totalMiB) ? Math.round(totalMiB * MIB) : null,
      vramUsedBytes: Number.isFinite(usedMiB) ? Math.round(usedMiB * MIB) : null,
      utilizationPercent: Number.isFinite(util) ? util : null,
      temperatureC: Number.isFinite(temp) ? temp : null,
      source: "nvidia-smi",
    });
  }
  return gpus;
}

function runNvidiaSmi(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "nvidia-smi",
      ["--query-gpu=name,memory.total,memory.used,utilization.gpu,temperature.gpu", "--format=csv,noheader,nounits"],
      { timeout: 1500, maxBuffer: 64 * 1024, encoding: "utf8" },
      (err, stdout) => {
        if (err) resolve(null);
        else resolve(stdout);
      },
    );
  });
}

function readSysfsGpus(sysRoot = "/sys"): GpuInfo[] {
  const drm = path.join(sysRoot, "class", "drm");
  if (!fs.existsSync(drm)) return [];
  const gpus: GpuInfo[] = [];
  const seen = new Set<string>();
  let entries: string[];
  try {
    entries = fs.readdirSync(drm).filter((name) => /^card\d+$/.test(name));
  } catch {
    return [];
  }
  for (const entry of entries) {
    const device = path.join(drm, entry, "device");
    let real: string;
    try {
      real = fs.realpathSync(device);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    try {
      const vendor = fs.readFileSync(path.join(real, "vendor"), "utf8").trim().toLowerCase();
      if (vendor !== "0x1002") continue; // AMD GPUs expose these sysfs counters
      const readNum = (name: string): number | null => {
        try {
          const n = Number(fs.readFileSync(path.join(real, name), "utf8").trim());
          return Number.isFinite(n) ? n : null;
        } catch {
          return null;
        }
      };
      const total = readNum("mem_info_vram_total");
      const used = readNum("mem_info_vram_used");
      const busy = readNum("gpu_busy_percent");
      let name = "AMD GPU";
      try {
        name = fs.readFileSync(path.join(real, "product_name"), "utf8").trim() || name;
      } catch {
      }
      gpus.push({
        name,
        vramTotalBytes: total,
        vramUsedBytes: used,
        utilizationPercent: busy,
        temperatureC: null,
        source: "sysfs",
      });
    } catch {
    }
  }
  return gpus;
}

export interface SystemMonitorOptions {
  procRoot?: string;
  sysRoot?: string;
  nvidiaSmi?: () => Promise<string | null>;
}

export class SystemMonitor {
  private prevCpu: CpuTimes | null = null;
  private readonly procRoot: string;
  private readonly sysRoot: string;
  private readonly nvidiaSmi: () => Promise<string | null>;

  constructor(options: SystemMonitorOptions = {}) {
    this.procRoot = options.procRoot ?? "/proc";
    this.sysRoot = options.sysRoot ?? "/sys";
    this.nvidiaSmi = options.nvidiaSmi ?? runNvidiaSmi;
  }

  async sample(): Promise<SystemSnapshot> {
    let cpuTimes: CpuTimes | null = null;
    let cpuPercent: number | null = null;
    try {
      cpuTimes = parseProcStatCpu(fs.readFileSync(path.join(this.procRoot, "stat"), "utf8"));
      if (cpuTimes && this.prevCpu) cpuPercent = cpuPercentBetween(this.prevCpu, cpuTimes);
      if (cpuTimes) this.prevCpu = cpuTimes;
    } catch {
    }

    let memory: MemoryInfo | null = null;
    try {
      memory = parseMeminfo(fs.readFileSync(path.join(this.procRoot, "meminfo"), "utf8"));
    } catch {
      memory = null;
    }

    let gpus: GpuInfo[] = [];
    const nvidiaText = await this.nvidiaSmi();
    if (nvidiaText) gpus = parseNvidiaSmiCsv(nvidiaText);
    if (gpus.length === 0) gpus = readSysfsGpus(this.sysRoot);

    const load = typeof osLoadAvg === "function" ? osLoadAvg() : null;
    return {
      timestamp: Date.now(),
      cpuPercent,
      memory,
      gpus,
      ownRssBytes: process.memoryUsage().rss,
      loadAverage: load,
    };
  }
}

function osLoadAvg(): [number, number, number] | null {
  try {
    const avg = os.loadavg();
    return [avg[0] ?? 0, avg[1] ?? 0, avg[2] ?? 0];
  } catch {
    return null;
  }
}

export function aggregateVram(gpus: GpuInfo[]): { total: number | null; used: number | null } {
  let total: number | null = null;
  let used: number | null = null;
  for (const g of gpus) {
    if (g.vramTotalBytes !== null) total = (total ?? 0) + g.vramTotalBytes;
    if (g.vramUsedBytes !== null) used = (used ?? 0) + g.vramUsedBytes;
  }
  return { total, used };
}

export function primaryGpu(gpus: GpuInfo[]): GpuInfo | null {
  return gpus[0] ?? null;
}
