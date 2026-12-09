// Controlled rendering-setup workload. A draw is not required to measure matrix preparation.
const button = document.getElementById('start');
const output = document.getElementById('result');
const seed = 7521;
const slots = 32;
const repeats = 2400;

function matrixHotPath(key) {
  let x = key ^ 822;
  for (let i = 0; i < 50_000; i++) x = (Math.imul(x ^ i, 1664525) + 1013904223) | 0;
  return x;
}

async function setup() {
  const mode = await (await fetch('/condition', { cache: 'no-store' })).text();
  const cached = new Map();
  button.disabled = false;
  output.textContent = 'Ready';
  button.onclick = () => {
    cached.clear();
    let checksum = 0;
    for (let i = 0; i < repeats; i++) {
      const key = seed + (i % slots);
      let value = cached.get(key);
      if (value === undefined) {
        value = matrixHotPath(key);
        if (mode === 'memoized') cached.set(key, value);
      }
      checksum = (checksum + Math.imul(value, i)) | 0;
    }
    output.textContent = 'Finished ' + checksum + ' cache ' + cached.size;
    navigator.sendBeacon('/oracle', JSON.stringify({ checksum, cacheEntries: cached.size }));
  };
}

void setup();
