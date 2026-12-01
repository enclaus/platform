// The landing hero's "decryption lens": the hero is a field of ciphertext and a round lens shows the
// contract code beneath it (under the mouse; drifting on its own without one). Canvas 2D, no
// libraries. Loaded by prototype/index.html and, as /assets/lens.js, by the app's LandingEffects.
// Starts once per hero element and stops when the hero leaves the page.
window.EnclausLens = window.EnclausLens || function start(hero) {
  if (!hero || hero.dataset.lensStarted) return () => {};
  hero.dataset.lensStarted = "1";
  let stopped = false;
  // Hide the copy only while the intro plays, and reveal it after 2.6 s whatever happens (animation
  // frames pause in hidden tabs, so the intro alone must never be the only way to show the text).
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) hero.classList.add("is-intro");
  setTimeout(() => hero.classList.add("is-ready"), 2600);

  const SOURCE = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\n\n/// Bug: sends ETH before clearing the balance, so a contract can re-enter withdraw().\ncontract Vault {\n    mapping(address => uint256) public balanceOf;\n\n    function deposit() external payable {\n        balanceOf[msg.sender] += msg.value;\n    }\n\n    function withdraw() external {\n        uint256 amount = balanceOf[msg.sender];\n        require(amount > 0, \"nothing to withdraw\");\n        (bool ok,) = msg.sender.call{value: amount}(\"\");\n        require(ok, \"send failed\");\n        balanceOf[msg.sender] = 0;\n    }\n}\n\ncontract Scenario {\n    Vault public immutable vault;\n\n    constructor() payable {\n        vault = new Vault();\n        vault.deposit{value: msg.value}(); // other users' deposits\n    }\n\n    function target() external view returns (address) {\n        return address(vault);\n    }\n}\n\n// SPDX-License-Identifier: MIT\npragma solidity 0.8.24;\n\n/// Bug: initialize() can be called again by anyone, so the owner can be replaced.\ncontract Treasury {\n    address public owner;\n    bool public initialized;\n\n    function initialize(address newOwner) external {\n        owner = newOwner;\n        initialized = true;\n    }\n}\n\ncontract Scenario {\n    Treasury public immutable treasury;\n\n    constructor() payable {\n        treasury = new Treasury();\n        treasury.initialize(address(this));\n    }\n\n    function target() external view returns (address) {\n        return address(treasury);\n    }\n}\n";
  const canvas = hero.querySelector("canvas");
  const ctx = canvas.getContext("2d");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const HEX = "0123456789abcdef";
  const CELL_W = 10.2, CELL_H = 18, FONT = '13px "Chivo Mono", ui-monospace, monospace';
  let cols = 0, rows = 0, cipher = [], plain = [], dpr = 1;
  const lens = { x: 0, y: 0, tx: 0, ty: 0, r: 150 };
  let pointer = false, intro = !reduced, introStart = performance.now(), stamp = 0;

  // The plaintext, wrapped into the grid: the contract source, repeated, one character per cell.
  function layout() {
    dpr = Math.min(devicePixelRatio || 1, 2);
    const w = hero.clientWidth, h = hero.clientHeight;
    canvas.width = w * dpr; canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    cols = Math.ceil(w / CELL_W) + 1; rows = Math.ceil(h / CELL_H) + 1;
    const lines = SOURCE.replace(/\t/g, "    ").split("\n");
    plain = []; cipher = [];
    // The code is tiled in blocks of 64 columns, each block starting at a different line, so the lens
    // finds code wherever it is.
    const BLOCK = 64;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const block = Math.floor(c / BLOCK);
        const line = lines[(r + block * 11) % lines.length];
        plain.push(line[(c % BLOCK) - 2] ?? " ");
        cipher.push(HEX[(Math.random() * 16) | 0]);
      }
    }
    lens.r = Math.max(110, Math.min(w, h) * 0.17);
  }

  function draw(now) {
    const w = hero.clientWidth, h = hero.clientHeight;
    // Intro: the lens sweeps across on its own, then the seal lands and the copy appears.
    if (intro) {
      const t = Math.min(1, (now - introStart) / 2200);
      const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      lens.tx = w * (0.15 + 0.72 * e); lens.ty = h * (0.62 - 0.18 * Math.sin(e * Math.PI));
      if (t >= 1) { intro = false; stamp = now; hero.classList.add("is-ready"); }
    } else if (!pointer) {
      const t = now / 1000;   // no cursor (phones): drift slowly
      lens.tx = w * (0.68 + 0.16 * Math.sin(t * 0.35)); lens.ty = h * (0.46 + 0.16 * Math.sin(t * 0.5));
    }
    lens.x += (lens.tx - lens.x) * 0.12; lens.y += (lens.ty - lens.y) * 0.12;

    ctx.clearRect(0, 0, w, h);
    ctx.font = FONT; ctx.textBaseline = "top";
    // A few cipher characters change every frame: the field is alive.
    for (let i = 0; i < 40; i++) cipher[(Math.random() * cipher.length) | 0] = HEX[(Math.random() * 16) | 0];
    const r2 = lens.r * lens.r;
    for (let row = 0; row < rows; row++) {
      const y = row * CELL_H;
      for (let c = 0; c < cols; c++) {
        const x = c * CELL_W, i = row * cols + c;
        const dx = x + CELL_W / 2 - lens.x, dy = y + CELL_H / 2 - lens.y, d2 = dx * dx + dy * dy;
        if (d2 < r2) {
          const ch = plain[i];
          if (ch === " ") continue;
          const edge = Math.sqrt(d2) / lens.r;           // 0 centre .. 1 rim
          ctx.fillStyle = edge > 0.86 ? "rgba(243,240,232,0.35)" : "rgba(243,240,232," + (1 - edge * 0.35).toFixed(2) + ")";
          ctx.fillText(ch, x, y);
        } else {
          ctx.fillStyle = "rgba(243,240,232,0.11)";
          ctx.fillText(cipher[i], x, y);
        }
      }
    }
    // The lens: a dark glass disc under the text would hide it, so only a rim and a soft glow.
    const g = ctx.createRadialGradient(lens.x, lens.y, lens.r * 0.6, lens.x, lens.y, lens.r * 1.25);
    g.addColorStop(0, "rgba(41,129,224,0)"); g.addColorStop(0.8, "rgba(41,129,224,0.18)"); g.addColorStop(1, "rgba(41,129,224,0)");
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(lens.x, lens.y, lens.r * 1.25, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "rgba(243,240,232,0.85)"; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(lens.x, lens.y, lens.r, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([2, 6]); ctx.strokeStyle = "rgba(243,240,232,0.45)";
    ctx.beginPath(); ctx.arc(lens.x, lens.y, lens.r + 10, now / 900, now / 900 + Math.PI * 1.7); ctx.stroke(); ctx.setLineDash([]);
    // The seal landing after the intro: a ring that shrinks onto the lens and fades.
    if (stamp) {
      const k = Math.min(1, (now - stamp) / 700);
      if (k < 1) {
        ctx.strokeStyle = "rgba(243,240,232," + (1 - k).toFixed(2) + ")"; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.arc(lens.x, lens.y, lens.r * (1.8 - 0.8 * k), 0, Math.PI * 2); ctx.stroke();
      }
    }
    ctx.font = '700 10px "Chivo Mono", monospace'; ctx.fillStyle = "rgba(243,240,232,0.8)";
    ctx.fillText("DECRYPTED FOR YOU", lens.x - 52, lens.y + lens.r + 18);
    if (!stopped && hero.isConnected) requestAnimationFrame(draw);
  }

  hero.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse") return;
    const box = hero.getBoundingClientRect();
    pointer = true; intro = false; hero.classList.add("is-ready");
    lens.tx = e.clientX - box.left; lens.ty = e.clientY - box.top;
  });
  hero.addEventListener("pointerleave", () => { pointer = false; });
  addEventListener("resize", layout);
  layout();
  // Start where the intro sweep starts, so the lens does not fly in from a corner.
  lens.x = lens.tx = hero.clientWidth * 0.15; lens.y = lens.ty = hero.clientHeight * 0.62;
  if (reduced) { hero.classList.add("is-ready"); lens.x = lens.tx = hero.clientWidth * 0.72; lens.y = lens.ty = hero.clientHeight * 0.45; }
  document.fonts.ready.then(() => requestAnimationFrame(draw));

  return () => { stopped = true; };
};
document.querySelectorAll(".hero--lens").forEach((hero) => window.EnclausLens(hero));
