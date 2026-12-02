// GPU detection and choice of the PyTorch build to install
// (NVIDIA CUDA on Windows/Linux, Metal "MPS" on Apple Silicon, CPU otherwise).

const { execFile } = require('node:child_process');

/**
 * Parses `nvidia-smi --query-gpu=name,memory.total,driver_version,compute_cap
 * --format=csv,noheader,nounits` output (first GPU only).
 */
function parseNvidiaSmi(stdout) {
  const line = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return null;
  const [name, mem, driver, cap] = line.split(',').map((s) => s.trim());
  if (!name) return null;
  const memoryMB = Number.parseInt(mem, 10);
  const computeCap = Number.parseFloat(cap);
  return {
    name,
    memoryMB: Number.isFinite(memoryMB) ? memoryMB : null,
    driver: driver || null,
    computeCap: Number.isFinite(computeCap) ? computeCap : null,
  };
}

/**
 * Chooses the PyTorch wheel index for a GPU.
 * - Pascal..Hopper (compute capability < 10): CUDA 12.6 builds (the last ones
 *   that still include Pascal/GTX 10xx kernels).
 * - Blackwell (RTX 50xx, compute capability >= 10): CUDA 12.8 builds.
 * - No GPU, too old driver or too old card: CPU build.
 */
function chooseTorchBackend(gpu, platform = process.platform, arch = process.arch) {
  if (platform === 'darwin') {
    // audio-separator needs PyTorch >= 2.3, which is not published for Intel Macs.
    return arch === 'arm64'
      ? { backend: 'mps', reason: 'Puce Apple : accélération Metal' }
      : { backend: 'unsupported', reason: 'Le moteur de séparation n’est pas disponible sur les Mac Intel (PyTorch n’y est plus publié).' };
  }
  if (!gpu) return { backend: 'cpu', reason: 'Aucune carte graphique NVIDIA détectée' };
  const driverMajor = Number.parseInt(String(gpu.driver || '0').split('.')[0], 10) || 0;
  const cap = gpu.computeCap;
  if (cap !== null && cap < 5.0) {
    return { backend: 'cpu', reason: `Carte ${gpu.name} trop ancienne pour PyTorch` };
  }
  if (cap !== null && cap >= 10) {
    if (driverMajor < 570) {
      return { backend: 'cpu', reason: `Pilote NVIDIA ${gpu.driver} trop ancien (570 minimum requis)` };
    }
    return { backend: 'cu128', reason: `${gpu.name} (CUDA 12.8)` };
  }
  if (driverMajor < 528) {
    return { backend: 'cpu', reason: `Pilote NVIDIA ${gpu.driver} trop ancien (528 minimum requis)` };
  }
  return { backend: 'cu126', reason: `${gpu.name} (CUDA 12.6)` };
}

/** PyTorch wheel index of a backend (null = default PyPI index). */
function torchIndexUrl(backend) {
  return ['cu126', 'cu128', 'cpu'].includes(backend) ? `https://download.pytorch.org/whl/${backend}` : null;
}

/**
 * Approximate download / disk sizes (bytes) of the separation engine for a
 * backend: Python + PyTorch + audio-separator + models (Demucs, BS-RoFormer).
 */
function engineSizes(backend) {
  const GB = 1e9;
  switch (backend) {
    case 'cu126':
      return { download: 3.7 * GB, disk: 6 * GB };
    case 'cu128':
      return { download: 3.9 * GB, disk: 6.5 * GB };
    case 'mps':
      return { download: 1.1 * GB, disk: 1.8 * GB };
    case 'unsupported':
      return null;
    default:
      return { download: 1.2 * GB, disk: 2 * GB };
  }
}

/** Resolves to the GPU description (NVIDIA via nvidia-smi, or Apple Silicon) or null. */
function detectGpu(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin') {
    return Promise.resolve(arch === 'arm64' ? { name: 'Puce Apple (Metal)', apple: true, memoryMB: null, driver: null, computeCap: null } : null);
  }
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=name,memory.total,driver_version,compute_cap', '--format=csv,noheader,nounits'],
      { timeout: 10000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(null);
        resolve(parseNvidiaSmi(stdout));
      },
    );
  });
}

module.exports = { detectGpu, parseNvidiaSmi, chooseTorchBackend, torchIndexUrl, engineSizes };
