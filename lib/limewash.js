// Fond studio peint : enduit a la chaux (limewash) sous une softbox haut-gauche, dans la couleur choisie (backdrop.suggest).
// Choix de l'utilisateur (28/11, planche r10 : rayures sur Argile, « enduit a la chaux ») ; r12 = ce rendu avec les correctifs des juges.
//   studioBg(sh, L, { mask, seed }) -> RGBA 1200 x 1600 opaque. L = backdrop.lighting(rgb) (couleur, softbox, plage de lumiere,
//   plafond) ; sh = assombrissement des ombres (flatShadow, 0..1, null = aucun) ; mask = vetement place (Float32 1200 x 1600, null =
//   aucun) ; seed = graine tiree de la photo (meme photo -> meme mur, deux photos -> deux murs).
//   lumiere : softbox haut-gauche (cos / d^2 + fill), plage p1-p99 du cadre = L.fall ; cote clair en genou tanh sous la marge (plafond
//             L.top). Fond pale (peu de marge sous L.top : Nuage, ton sur ton, Sable Auto) : la lumiere est bornee a une part de la
//             marge (meme pente des deux cotes de l'anneau, qui reste a plat autour de la couleur) et se lit dans la chute au-dela de
//             l'anneau vers le bas-droite ; le haut-gauche reste sous le plafond avec la place des marques claires (pas de plateau),
//             grands nuages attenues, marques sombres bornees comme les claires (pas de taches grises isolees).
//   matiere : nuages en fBm (sigma 175 -> 11 px, deformes de ~40 px), 60 passes de brosse croisees a +-45 deg (300-650 x 140-260 px,
//             lisere de bord humide, surtout claires : traces claires du choix), stries de poils dans les passes, dent fine et grain
//             photo. Relief 40-600 px du fond visible ramene a une cible (meme relief d'une graine a l'autre).
//   couleur : table EV -> sRGB : chroma tenue dans la chute et les marques sombres, marques claires a chromaticite constante (pas de
//             rose blanchi), epaule du canal max sous L.top (pas de plateau blanc).
//   anneau  : la couleur moyenne du mur (sans ombre) sur l'anneau 0-150 px autour du vetement = rgb choisi ; l'ombre multiplie ensuite.
// Chaque boucle chaude est un petit noyau (une ligne, une passe de brosse) appele de nombreuses fois : V8 l'optimise comme une fonction
// entiere au lieu de compiler par OSR des boucles d'une grande fonction (etat lent intermittent dans l'appli). Cout : ~90-130 ms (node,
// PC, chemin composeStudio). Auto-test : node pipeline/photo/test_retouch.mjs
import { oklab } from './backdrop.js';

const W = 1200, H = 1600, S = 4, w = W / S, h = H / S, n0 = w * h, w8 = W / 8, h8 = H / 8, clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const P = {
  farH: 0.4,                                          // marge (EV sous L.top) en dessous de laquelle le fond est « pale » : u = (farH - marge) / 0,35
  hm: 0.4,                                            // fond pale : lumiere bornee a marge x (1 - 0,6 sqrt(u)) (haut-gauche hors de l'epaule), meme pente des deux cotes de l'anneau
  far: 3, farW: 0.1, ringLo: 0.05,                    // ... chute au-dela de l'anneau : pente + 3 u sous son p5, raccord quadratique sur 0,1 EV
  fb: 0.55, fbE: 0.2, dnU: 0.2,                       // ... cote sombre : matiere x (1 - 0,55 u) ; marques sombres x (1 - 0,2 u)
  lowU: 0.6, dR: 1.5,                                 // ... grands nuages (> ~600 px) x (1 - 0,6 u) ; marques sombres bornees (tanh) a 1,5 x marge, comme les claires sous le plafond
  cloud: 1.4, mottle: 0.9, stroke: 2.2, brist: 0.3, tooth: [0.21, 0.3],   // ecarts-types en L* (dent ~2 px, sable ~6 px nul des pale 0,7)
  fbm: [175, 90, 45, 22, 11], oct: [1, 0.7, 0.5, 0.35, 0.25],   // nuages : fBm 700 -> 45 px de longueur d'onde (sigma ~ lambda / 4), poids
  warp: [40, 20, 40], warpS: [225, 108],              // deformation (px) a sigma 225 / 108 px, petite echelle bornee a 40 px (pas de fumee)
  strokeUp: [1.0, 0.55],                              // passes claires x 1 jusqu'a L 0,80, x 0,55 des L 0,90 (fond pale)
  dn: [0.65, 1.0], upDark: 0.2,                       // matiere : cote sombre x 0,65 jusqu'a L 0,80, x 1 des 0,90 ; cote clair x 0,8 sur fond sombre
  strokeDark: 0.55, bristDark: 0.6, toothDark: 0.75, // facteurs sur fond sombre (pas de « photo de classe »)
  paleUp: 0.65, paleUpN: 0.5,                         // fond pale : marques claires x 0,65 (quasi-blanc neutre : x 0,5)
  relief: 1.5, reliefDark: 0.15,                      // relief vise (L*) ; x (1 - 0,15 dark^2)
  lim: 4,                                             // limiteur doux de la matiere (x ecart-type combine) : ne coupe que les cumuls extremes
  grain: [1.3, 0.96], chromaN: 0.35,                  // grain photo correle (niveaux sRGB, clair / sombre), part de bruit chroma
  chroma: 0.12, warm: 0.002, warmN: 0.004, yellow: 7, // table : chroma +12 %/EV de chute, derives chaudes, jaunes vers l'ambre
};

const LIN = Float64Array.from({ length: 256 }, (_, v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
const encF = (l) => 255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055);
const toLin = (L, a, b) => {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
};
const mix = (x) => { x = Math.imul(x ^ (x >>> 16), 0x85ebca6b); x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35); return (x ^ (x >>> 16)) >>> 0; };
function rng(s) { return () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const smooth = (v) => (v <= 0 ? 0 : v >= 1 ? 1 : v * v * (3 - 2 * v));
const sdev = (a) => { let s = 0, q = 0; for (const v of a) { s += v; q += v * v; } s /= a.length; return Math.sqrt(Math.max(1e-12, q / a.length - s * s)); };

// Flou boite (rayon r, bords repetes) d'un tableau cw x ch, le long des lignes / des colonnes.
function boxH(a, cw, ch, r) {
  const buf = new Float32Array(cw + 2 * r + 2), inv = 1 / (2 * r + 1);
  for (let o = 0; o < ch; o++) {
    const b0 = o * cw;
    buf.set(a.subarray(b0, b0 + cw), r + 1); buf.fill(buf[r + 1], 0, r + 1); buf.fill(buf[cw + r], cw + r + 1);
    let acc = 0;
    for (let k = 1; k <= 2 * r + 1; k++) acc += buf[k];
    for (let k = 0; k < cw; k++) { a[b0 + k] = acc * inv; acc += buf[k + 2 * r + 2] - buf[k + 1]; }
  }
}
function boxV(a, cw, ch, r) {
  const src = a.slice(), acc = new Float32Array(cw), inv = 1 / (2 * r + 1), row = (y) => Math.min(ch - 1, Math.max(0, y)) * cw;
  for (let k = -r; k <= r; k++) { const o = row(k); for (let x = 0; x < cw; x++) acc[x] += src[o + x]; }
  for (let y = 0; y < ch; y++) {
    const o = y * cw, add = row(y + r + 1), sub = row(y - r);
    for (let x = 0; x < cw; x++) { a[o + x] = acc[x] * inv; acc[x] += src[add + x] - src[sub + x]; }
  }
}
const rad = (s) => Math.max(1, Math.round(Math.sqrt(s * s + 0.25) - 0.5));   // 3 boites de rayon r : sigma = sqrt(r (r + 1)) pas

// Bruit blanc flou d'ecart-type spatial s (px plein cadre), ecart-type 1, sur le cadre + 240 px de marge (deformation ; au-dela, bord
// repete), grille a 2,5 pas par sigma. sample(f, X, Y) : bilineaire (X, Y en px plein cadre).
function field(rnd, s) {
  const M = 240, st = Math.max(2, s / 2.5), gw = Math.ceil((W + 2 * M) / st) + 2, gh = Math.ceil((H + 2 * M) / st) + 2, a = new Float32Array(gw * gh);
  for (let i = 0; i < a.length; i++) a[i] = rnd() - 0.5;
  const r = rad(s / st);
  for (let k = 0; k < 3; k++) { boxH(a, gw, gh, r); boxV(a, gw, gh, r); }
  const kn = 1 / sdev(a);
  for (let i = 0; i < a.length; i++) a[i] *= kn;
  return { a, gw, gh, st };
}
function sample(f, X, Y) {
  const { a, gw, gh, st } = f, fx = clamp((X + 240) / st, 0, gw - 1.001), fy = clamp((Y + 240) / st, 0, gh - 1.001), x0 = fx | 0, y0 = fy | 0, tx = fx - x0, ty = fy - y0, i = y0 * gw + x0;
  return (1 - ty) * (a[i] + tx * (a[i + 1] - a[i])) + ty * (a[i + gw] + tx * (a[i + gw + 1] - a[i + gw]));
}

// Profil 1D lisse (bruit blanc, passes de boite de rayon r), periodique n, ecart-type 1.
function prof(rnd, n, r, passes) {
  let a = Float32Array.from({ length: n }, () => rnd() - 0.5), b = new Float32Array(n);
  for (let p = 0; p < passes; p++) {
    let s = 0;
    for (let k = -r; k <= r; k++) s += a[(k + n) % n];
    for (let i = 0; i < n; i++) { b[i] = s / (2 * r + 1); s += a[(i + r + 1) % n] - a[(i - r + n) % n]; }
    [a, b] = [b, a];
  }
  const k = 1 / sdev(a);
  for (let i = 0; i < n; i++) a[i] *= k;
  return a;
}
const RIM = Float32Array.from({ length: 241 }, (_, k) => (k / 40) * Math.exp(1 - k / 40));   // lisere : rb e^(1 - rb), rb dans [0, 6]
// Tuile de bruit blanc adouci ([1 2 1] x passes, torique), ecart-type 1.
function tile(rnd, n, passes) {
  let a = Float32Array.from({ length: n * n }, () => rnd() - 0.5), b = new Float32Array(n * n);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) b[y * n + x] = a[y * n + ((x + n - 1) % n)] + 2 * a[y * n + x] + a[y * n + ((x + 1) % n)];
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) a[y * n + x] = b[((y + n - 1) % n) * n + x] + 2 * b[y * n + x] + b[((y + 1) % n) * n + x];
  }
  const k = 1 / sdev(a);
  for (let i = 0; i < a.length; i++) a[i] *= k;
  return a;
}

// Table e (EV) -> sRGB flottant. Chute (e < 0) : chroma +P.chroma par EV (la couleur se creuse), quasi-blancs legerement chauds, jaunes
// tournes vers l'ambre. Cote clair : chromaticite constante. Epaule du canal max sous cap a l'echelle (teinte et chroma relative gardees) :
// la table ne depasse jamais cap, la couleur elle-meme (e = 0) passe intacte.
const E0 = -5, E1 = 1.5, NT = 4096, KT = (NT - 1) / (E1 - E0);
// sRGB flottant (pas 1/16) -> lineaire, lineaire (pas 1/SN) -> sRGB flottant : ombres en lumiere lineaire
const SN = 8192, DL = Float32Array.from({ length: 4097 }, (_, k) => { const v = Math.min(1, k / 16 / 255); return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }), SE = Float32Array.from({ length: SN + 1 }, (_, k) => encF(k / SN));
function table(rgb, dark, cap) {
  const [L0, a0, b0] = oklab(...rgb), C0 = Math.hypot(a0, b0), h0 = (Math.atan2(b0, a0) * 180) / Math.PI, wx = Math.cos((75 * Math.PI) / 180), wy = Math.sin((75 * Math.PI) / 180);
  const yel = C0 > 0.015 ? Math.max(0, 1 - Math.abs(h0 - 95) / 30) : 0, neu = Math.max(0, 1 - C0 / 0.02) * clamp((L0 - 0.75) / 0.15, 0, 1);
  const m0 = Math.min(Math.max(...rgb.map((v) => LIN[v])), 0.995 * cap), kn = Math.max(0.8 * cap, Math.min(m0, 0.97 * cap)), lut = new Float32Array(3 * NT), lum = new Float32Array(NT);
  const ps = m0 > kn ? (kn + (cap - kn) * Math.atanh((m0 - kn) / (cap - kn))) / m0 : 1;
  for (let t = 0; t < NT; t++) {
    const e = E0 + t / KT, k = 2 ** e, f = Math.min(2, -e), cs = e < 0 ? 1 + P.chroma * f : 1;
    const dw = e < 0 ? -P.warm * f * dark + P.warmN * f * neu : 0, rot = e < 0 ? (-P.yellow * f * yel * Math.PI) / 180 : 0, ca = Math.cos(rot), sa = Math.sin(rot);
    const kc = Math.cbrt(k), A = a0 * cs * kc, B = b0 * cs * kc;   // cbrt(k) : L, a, b ensemble = meme chromaticite ; cs : creusement
    let c = toLin(L0 * kc, ca * A - sa * B + wx * dw * kc, sa * A + ca * B + wy * dw * kc).map((v) => Math.max(0, v) * ps);
    const m = Math.max(...c);
    if (m > kn) { const q = (kn + (cap - kn) * Math.tanh((m - kn) / (cap - kn))) / m; c = c.map((v) => v * q); }
    for (let ch = 0; ch < 3; ch++) lut[3 * t + ch] = encF(Math.min(1, c[ch]));
    lum[t] = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  return { lut, lum };
}

// Echantillonne a (grille wa x ha, pas sa, centres) en bilineaire aux centres d'une grille wb x hb de pas sb.
function upsample(a, wa, ha, sa, wb, hb, sb) {
  const o = new Float32Array(wb * hb), XI = new Int32Array(wb), XT = new Float32Array(wb);
  for (let x = 0; x < wb; x++) { const f = clamp(((x + 0.5) * sb) / sa - 0.5, 0, wa - 1.001); XI[x] = f | 0; XT[x] = f - XI[x]; }
  for (let y = 0; y < hb; y++) upRow(a, wa, ha, sa, wb, sb, o, XI, XT, y);
  return o;
}
function upRow(a, wa, ha, sa, wb, sb, o, XI, XT, y) {
  const f = clamp(((y + 0.5) * sb) / sa - 0.5, 0, ha - 1.001), y0 = f | 0, ty = f - y0, r0 = y0 * wa, r1 = r0 + wa;
  for (let x = 0; x < wb; x++) { const i = XI[x], t = XT[x], u = a[r0 + i] + t * (a[r0 + i + 1] - a[r0 + i]), v = a[r1 + i] + t * (a[r1 + i + 1] - a[r1 + i]); o[y * wb + x] = u + ty * (v - u); }
}
// Ligne y (grille de sortie de pas sb) d'un champ a (wa x ha, pas sa) interpolee verticalement dans row (wa valeurs).
function rowAt(a, wa, ha, sa, y, sb, row) {
  const f = clamp(((y + 0.5) * sb) / sa - 0.5, 0, ha - 1.001), y0 = f | 0, ty = f - y0, r0 = y0 * wa;
  for (let x = 0; x < wa; x++) row[x] = a[r0 + x] + ty * (a[r0 + wa + x] - a[r0 + x]);
}

// ---- noyaux (une ligne ou une passe par appel ; c = contexte d'une peinture, toujours de meme forme) ----
// Softbox : eclairement relatif en (x, y) (unites de largeur de cadre).
function keyAt(K, x, y) { const v0 = x - K.sx, v1 = y - K.sy, d = Math.sqrt(v0 * v0 + v1 * v1 + K.hz * K.hz), cf = Math.max(0, (v0 * K.ax0 + v1 * K.ax1 + K.hz * K.hz) / d / K.al); return ((K.hz / d) * cf) / (d * d); }
// 1/8 : deformation, nuages (sigma 175 / 90 px), modulation lente, lumiere (log2 de l'eclairement relatif)
function lowRow(c, y) {
  const { A1, A2, AX, o1, o2, K } = c, Y = (y + 0.5) * 8;
  for (let x = 0; x < w8; x++) {
    const X = (x + 0.5) * 8, i = y * w8 + x, dx = A1 * sample(c.wa, X, Y) + AX * Math.tanh((A2 * sample(c.wc, X, Y)) / AX), dy = A1 * sample(c.wb, X, Y) + AX * Math.tanh((A2 * sample(c.wd, X, Y)) / AX), Xw = X + dx, Yw = Y + dy;
    c.DX8[i] = dx; c.DY8[i] = dy; c.CL8[i] = o1 * sample(c.c1, Xw, Yw) + o2 * sample(c.c2, Xw, Yw); c.AM8[i] = 1 + 0.25 * sample(c.amod, X, Y);
    c.LR8[i] = Math.log2((keyAt(K, X / W, Y / W) + K.fill * K.kc) / ((1 + K.fill) * K.kc));
  }
}
// 1/4 : nuages fins (sigma 45 / 22 / 11 px, deformes)
function moRow(c, y) {
  const { DX, DY, MO, o3, o4, o5 } = c;
  for (let x = 0; x < w; x++) { const i = y * w + x, Xw = (x + 0.5) * S + DX[i], Yw = (y + 0.5) * S + DY[i]; MO[i] = o3 * sample(c.m1, Xw, Yw) + o4 * sample(c.m2, Xw, Yw) + o5 * sample(c.m3, Xw, Yw); }
}
// Une passe de brosse : bande courbe (rayon R) de demi-longueur hl, demi-largeur hw, centre (cx, cy), angle (co, si)
function strokeRaster(c, cx, cy, co, si, hl, hw, R, amp, rw, dn, offB, offC, offE, offA, slant) {
  const { ST, BRI, BR, BC, EW, AP } = c, sag = (hl * hl) / (2 * Math.abs(R));
  const ex = Math.abs(co) * hl + Math.abs(si) * (1.3 * hw + sag), ey = Math.abs(si) * hl + Math.abs(co) * (1.3 * hw + sag);
  const i0 = Math.max(0, Math.floor((cx - ex) / S)), i1 = Math.min(w - 1, Math.ceil((cx + ex) / S)), j0 = Math.max(0, Math.floor((cy - ey) / S)), j1 = Math.min(h - 1, Math.ceil((cy + ey) / S));
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
    const X = (i + 0.5) * S - cx, Y = (j + 0.5) * S - cy, s = X * co + Y * si, t = Y * co - X * si - (s * s) / (2 * R);
    if (s > hl || s < -hl) continue;
    const sd = Math.floor(s * dn + hl), hwe = hw * (1 + 0.22 * EW[(sd + offE) & 1023]), at = Math.abs(t);   // bord irregulier
    if (at >= hwe) continue;
    const u = sd / (2 * hl), ea = smooth(u / 0.12) * smooth((1 - u) / 0.35), pr = smooth((hwe - at) / (0.35 * hwe)) * ea, rb = (hwe - at) / rw;
    if (pr <= 0) continue;
    const k = j * w + i, am = AP[(sd + offA) & 1023];
    ST[k] += amp * (pr * (0.75 + 0.25 * am) + (rb < 6 ? 0.45 * RIM[Math.round(rb * 40)] * ea * smooth(0.5 + 0.7 * am) : 0));
    BRI[k] += smooth((hwe - at) / (0.8 * hwe)) * ea * (0.4 + 0.8 * u) * BR[Math.floor(t + slant * s + offB) & 2047] * smooth(0.5 + 0.6 * BC[Math.floor(s * dn + offC) & 1023]);
  }
}
// Matiere combinee (EV) : nuages + marbrure + passes, limiteur doux, cote clair x kp, cote sombre x kn, stries de poils
function texRow(c, y) {
  const { T, AM, CL, MO, ST, BRI, lim, aC, aM, aS, aB, kCl, kMo, kSt, kp, kn } = c;
  for (let i = y * w, e = i + w; i < e; i++) { const t = lim * Math.tanh((AM[i] * (aC * kCl * CL[i] + aM * kMo * (1 + 0.3 * kCl * CL[i]) * MO[i] + aS * kSt * ST[i])) / lim); T[i] = (t > 0 ? kp * t : kn * t) + aB * BRI[i]; }
}
// Vetement a 1/4 (ml) et fond visible (alpha 0) ; dilatation de 150 px (lignes puis colonnes) ; anneau = dilate hors vetement
function maskRow(c, y, mask) {
  const { ml, vis } = c;
  for (let x = 0; x < w; x++) { const q = (y * S + 2) * W + x * S + 2, m = mask ? mask[q] : 0; ml[y * w + x] = m > 0.5 ? 1 : 0; if (m <= 0) vis[c.nv++] = y * w + x; }
}
function dilRow(c, y, R) { const { ml, tmp } = c; let n = 0; for (let x = -R; x < w; x++) { if (x + R < w) n += ml[y * w + x + R]; if (x - R - 1 >= 0) n -= ml[y * w + x - R - 1]; if (x >= 0) tmp[y * w + x] = n > 0 ? 1 : 0; } }
function dilCol(c, x, R) { const { tmp, dil } = c; let n = 0; for (let y = -R; y < h; y++) { if (y + R < h) n += tmp[(y + R) * w + x]; if (y - R - 1 >= 0) n -= tmp[(y - R - 1) * w + x]; if (y >= 0) dil[y * w + x] = n > 0 ? 1 : 0; } }
function ringRow(c, y) { const { dil, ml, ring } = c; for (let i = y * w, e = i + w; i < e; i++) if (dil[i] && !ml[i]) ring[c.nr++] = i; }
// Moyenne et moyenne des carres de T - HP sur une liste d'indices
function hpStats(T, HP, list, n) { let s = 0, q = 0; for (let k = 0; k < n; k++) { const v = T[list[k]] - HP[list[k]]; s += v; q += v * v; } return [s / n, q / n]; }
const scale = (a, k) => { for (let i = 0; i < a.length; i++) a[i] *= k; };
// Lumiere + matiere (EV) d'une ligne. e = eclairement relatif a l'anneau. Cote clair : genou tanh, plafond lh a l'echelle le ; cote
// sombre : meme pente lh / le (l'anneau garde sa moyenne : le mur n'est pas remonte), puis chute de pente far sous lo (raccord
// quadratique sur farW). u = 0 : lh = le = hb (genou sous la marge, cote sombre lineaire). u -> 1 (fond pale) : lh = hm x hb, le = haut
// de la lumiere du cadre (le haut-gauche reste sous le plafond avec la place des marques claires) ; matiere du cote sombre attenuee,
// marques sombres bornees a dR.
function lightRow(c, y) {
  const { F, LR, T, sev, cr, u, lh, le, dR, lo, fb } = c, far = P.far, fw = P.farW;
  for (let i = y * w, end = i + w; i < end; i++) {
    const e = sev * LR[i] - cr, x = lo - e, q = x <= 0 ? 0 : x < fw ? (x * x) / (2 * fw) : x - fw / 2;
    let t = e < 0 ? T[i] * (1 - fb * smooth(-e / P.fbE)) : T[i];
    if (t < 0 && u > 0) t = (1 - u) * t - u * dR * Math.tanh(-t / dR);
    F[i] = (e > 0 ? lh * Math.tanh(e / le) : (lh / le) * e - u * far * q) + t;
  }
}
// Luminance moyenne du mur sur l'anneau pour un decalage off
function ringLum(F, ring, nr, lum, off) {
  let acc = 0;
  for (let k = 0; k < nr; k++) { const t = Math.round((F[ring[k]] - off - E0) * KT); acc += lum[t < 0 ? 0 : t >= NT ? NT - 1 : t]; }
  return acc / nr;
}
// Pleine resolution, ligne y : dent fine (tuile 256, ~2 px) + grain de sable (tuile 241, ~6 px), table, ombre (multiplie le mur fini en
// lumiere lineaire, apres l'epaule), grain photo correle (tuile 233)
function fullRow(c, y, sh, out) {
  const { rF, FI, FT, TA, TB, TG, XB, XG, XC, lut, aTa, aTb, gS, cS } = c;
  rowAt(c.F, w, h, S, y, 1, rF);
  const ya = (y & 255) << 8, yb = (y % 241) * 241, yg = (y % 233) * 233, yc = ((y + 117) % 233) * 233;
  for (let x = 0; x < W; x++) {
    const p = y * W + x, i = FI[x];
    const e = rF[i] + FT[x] * (rF[i + 1] - rF[i]) + aTa * TA[ya + (x & 255)] + aTb * TB[yb + XB[x]];
    const t = 3 * (e <= E0 ? 0 : e >= E1 ? NT - 1 : Math.round((e - E0) * KT)), g = gS * TG[yg + XG[x]], ch = cS * TG[yc + XC[x]];
    const m = 1 - sh[p];
    if (m < 0.9999) { out[4 * p] = SE[(DL[(lut[t] * 16 + 0.5) | 0] * m * SN + 0.5) | 0] + g + ch; out[4 * p + 1] = SE[(DL[(lut[t + 1] * 16 + 0.5) | 0] * m * SN + 0.5) | 0] + g; out[4 * p + 2] = SE[(DL[(lut[t + 2] * 16 + 0.5) | 0] * m * SN + 0.5) | 0] + g - ch; }
    else { out[4 * p] = lut[t] + g + ch; out[4 * p + 1] = lut[t + 1] + g; out[4 * p + 2] = lut[t + 2] + g - ch; }
    out[4 * p + 3] = 255;
  }
}

export function studioBg(sh, L, { mask = null, seed = 0 } = {}) {
  sh ??= new Float32Array(W * H);
  const { rgb, top } = L, lab = oklab(...rgb), L0 = lab[0], dark = clamp((0.75 - L0) / 0.4, 0, 1), pale = clamp((L0 - 0.86) / 0.08, 0, 1);
  const neuK = clamp(1 - (Math.hypot(lab[1], lab[2]) - 0.008) / 0.012, 0, 1) * pale;   // quasi-blanc neutre (Nuage : 1, Sable / Brume : 0)
  const hb = Math.max(0.05, Math.log2(LIN[Math.round(top)] / Math.max(...rgb.map((v) => LIN[v]))));   // marge au-dessus de la couleur (EV)
  const u = clamp((P.farH - hb) / 0.35, 0, 1);   // 0 : marge suffisante ; 1 : aucune (fond pale)
  const Y0 = 0.2126 * LIN[rgb[0]] + 0.7152 * LIN[rgb[1]] + 0.0722 * LIN[rgb[2]], lev = 1 / ((116 / 3) * Math.cbrt(Y0) * Math.LN2);   // EV par L*
  const rnd = rng(mix(seed ^ 0x2545f491)), [A1, A2, AX] = P.warp, [s1, s2, s3, s4, s5] = P.fbm, [o1, o2, o3, o4, o5] = P.oct, n8 = w8 * h8;
  const { sx, sy, hz, fill } = L.key, K = { sx, sy, hz, fill, ax0: 0.5 - sx, ax1: 0.667 - sy, al: Math.hypot(0.5 - sx, 0.667 - sy, -hz), kc: 0 };
  K.kc = keyAt(K, 0.5, 0.667);
  const c = {
    A1, A2, AX, o1, o2, o3, o4, o5, K,
    wa: field(rnd, P.warpS[0]), wb: field(rnd, P.warpS[0]), wc: field(rnd, P.warpS[1]), wd: field(rnd, P.warpS[1]), c1: field(rnd, s1), c2: field(rnd, s2), amod: field(rnd, 420),
    m1: null, m2: null, m3: null, DX8: new Float32Array(n8), DY8: new Float32Array(n8), CL8: new Float32Array(n8), AM8: new Float32Array(n8), LR8: new Float32Array(n8),
    DX: null, DY: null, CL: null, AM: null, LR: null, MO: new Float32Array(n0), ST: new Float32Array(n0), BRI: new Float32Array(n0), BR: null, BC: null, EW: null, AP: null,
    T: new Float32Array(n0), lim: 0, aC: 0, aM: 0, aS: 0, aB: 0, kCl: 0, kMo: 0, kSt: 0, kp: 0, kn: 0,
    ml: new Uint8Array(n0), tmp: new Uint8Array(n0), dil: new Uint8Array(n0), vis: new Int32Array(n0), nv: 0, ring: new Int32Array(n0), nr: 0,
    F: new Float32Array(n0), sev: 0, cr: 0, u, lh: hb * (1 - (1 - P.hm) * Math.sqrt(u)), le: hb, dR: P.dR * hb, lo: 0, fb: P.fb * u,
    rF: new Float32Array(w), FI: new Int32Array(W), FT: new Float32Array(W), TA: null, TB: null, TG: null, XB: null, XG: null, XC: null, lut: null, aTa: 0, aTb: 0, gS: 0, cS: 0,
  };

  // --- 1/8 : deformation, nuages, modulation lente, lumiere ; puis 1/4 ---
  for (let y = 0; y < h8; y++) lowRow(c, y);
  const up = (a) => upsample(a, w8, h8, 8, w, h, S);
  c.DX = up(c.DX8); c.DY = up(c.DY8); c.CL = up(c.CL8); c.AM = up(c.AM8); c.LR = up(c.LR8);
  c.m1 = field(rnd, s3); c.m2 = field(rnd, s4); c.m3 = field(rnd, s5);
  for (let y = 0; y < h; y++) moRow(c, y);

  // --- 1/4 : passes de brosse : 60 bandes courbes croisees a +-45 deg (+-12), 300-650 x 140-260 px, bord irregulier, lisere de bord
  //     humide, surtout claires (78 %, 87 % sur fond sombre) ; stries de poils dans les passes ---
  const BR = prof(rnd, 2048, 5, 2), BRc = prof(rnd, 2048, 10, 2);
  c.BC = prof(rnd, 1024, 22, 3); c.EW = prof(rnd, 1024, 40, 3); c.AP = prof(rnd, 1024, 60, 3);
  for (let i = 0; i < 2048; i++) BR[i] = 0.75 * BR[i] + 0.45 * BRc[i];
  c.BR = BR;
  for (let gy = 0; gy < 6; gy++) for (let gx = 0; gx < 5; gx++) for (const d of [1, -1]) {
    const cx = ((gx + rnd() * 1.2 - 0.1) * W) / 5, cy = ((gy + rnd() * 1.2 - 0.1) * H) / 6, th = ((d * 45 + (rnd() - 0.5) * 24) * Math.PI) / 180, co = Math.cos(th), si = Math.sin(th);
    const hl = (300 + 350 * rnd()) / 2, hw = (140 + 120 * rnd()) / 2, R = (rnd() < 0.5 ? -1 : 1) * (450 + 750 * rnd());
    const amp = rnd() > 0.22 * (1 - 0.6 * dark) ? 0.5 + 0.5 * rnd() : -(0.3 + 0.4 * rnd()), rw = 12 + 14 * rnd(), dn = rnd() < 0.5 ? 1 : -1, offB = rnd() * 2048, offC = rnd() * 1024, offE = rnd() * 1024, offA = rnd() * 1024, slant = (rnd() - 0.5) * 0.05;
    strokeRaster(c, cx, cy, co, si, hl, hw, R, amp, rw, dn, offB, offC, offE, offA, slant);
  }
  const sUp = P.strokeUp[0] + (P.strokeUp[1] - P.strokeUp[0]) * clamp((L0 - 0.8) / 0.1, 0, 1), ST = c.ST;
  for (let i = 0; i < n0; i++) if (ST[i] > 0) ST[i] *= sUp;
  c.kCl = 1 / sdev(c.CL); c.kMo = 1 / sdev(c.MO); c.kSt = 1 / sdev(ST); c.aC = P.cloud * lev; c.aM = P.mottle * lev; c.aS = P.stroke * (1 - (1 - P.strokeDark) * dark) * lev; c.aB = (P.brist * (1 - (1 - P.bristDark) * dark) * lev) / sdev(c.BRI);
  c.kn = (P.dn[0] + (P.dn[1] - P.dn[0]) * clamp((L0 - 0.8) / 0.1, 0, 1)) * (1 - P.dnU * u); c.kp = (1 - (1 - P.paleUp - (P.paleUp - P.paleUpN) * neuK) * pale) * (1 - P.upDark * dark); c.lim = P.lim * Math.hypot(c.aC, c.aM, c.aS);
  for (let y = 0; y < h; y++) texRow(c, y);

  // --- anneau 0-150 px hors vetement (couleur) et fond visible : sans regard aux ombres (l'ombre ne fait que multiplier le mur) ---
  const Rd = Math.round(150 / S);
  for (let y = 0; y < h; y++) maskRow(c, y, mask);
  for (let y = 0; y < h; y++) dilRow(c, y, Rd);
  for (let x = 0; x < w; x++) dilCol(c, x, Rd);
  for (let y = 0; y < h; y++) ringRow(c, y);
  if (c.nr < 200) { c.nr = 0; for (let i = 0; i < n0; i++) if (!c.ml[i]) c.ring[c.nr++] = i; }   // pas de vetement, ou vetement plein cadre
  const ring = c.ring, nr = c.nr, vis = c.nv ? c.vis : ring, nv = c.nv || nr;
  // relief 40-600 px (T - flou ~150 px) du fond VISIBLE ramene a la cible (x 0,6-2,5) : d'une graine a l'autre, le mur montre le meme relief
  const T = c.T, HP = T.slice(), rH = rad(150 / S);
  for (let k = 0; k < 3; k++) { boxH(HP, w, h, rH); boxV(HP, w, h, rH); }
  const [sv, qv] = hpStats(T, HP, vis, nv);
  const kR = clamp((P.relief * (1 - P.reliefDark * dark * dark) * lev) / Math.sqrt(Math.max(1e-12, qv - sv * sv)), 0.6, 2.5);
  scale(T, kR);
  if (u > 0) { const k = P.lowU * u * kR; for (let i = 0; i < n0; i++) T[i] -= k * HP[i]; }   // fond pale : grands nuages attenues (un nuage clair du haut-gauche irait dans l'epaule)

  // --- lumiere : plage p1-p99 du cadre = L.fall, centree sur l'anneau (lightRow) ; table ; decalage : moyenne de l'anneau = rgb (pres
  //     de l'epaule la moyenne repond moins : jusqu'a 12 pas) ---
  const srt = Float32Array.from(c.LR8).sort(), spread = srt[Math.floor(0.99 * (n8 - 1))] - srt[Math.floor(0.01 * (n8 - 1))], LR = c.LR;
  c.sev = L.fall / Math.max(1e-6, spread);
  let cr = 0;
  for (let k = 0; k < nr; k++) cr += LR[ring[k]];
  c.cr = (c.sev * cr) / nr;
  if (u > 0) {
    const er = Float32Array.from({ length: Math.ceil(nr / 8) }, (_, k) => c.sev * LR[ring[8 * k]] - c.cr).sort();
    c.lo = er[Math.floor(P.ringLo * (er.length - 1))];
    c.le = (1 - u) * c.lh + u * Math.max(0.02, c.sev * srt[Math.floor(0.99 * (n8 - 1))] - c.cr);
  }
  for (let y = 0; y < h; y++) lightRow(c, y);
  const { lut, lum } = table(rgb, dark, LIN[Math.round(top)]), y0 = lum[Math.round(-E0 * KT)], F = c.F;
  let off = 0;
  for (let it = 0, d = 1; it < 12 && Math.abs(d) > 1e-4; it++) off += (d = Math.log2(ringLum(F, ring, nr, lum, off) / y0));
  for (let i = 0; i < n0; i++) F[i] -= off;

  // --- pleine resolution ---
  c.TA = tile(rnd, 256, 2); c.TB = tile(rnd, 241, 5); c.TG = tile(rnd, 233, 1);
  c.XB = Uint16Array.from({ length: W }, (_, x) => x % 241); c.XG = Uint16Array.from({ length: W }, (_, x) => x % 233); c.XC = Uint16Array.from({ length: W }, (_, x) => (x + 101) % 233);
  const kT = (1 - (1 - P.toothDark) * dark) * lev;
  c.aTa = P.tooth[0] * kT; c.aTb = P.tooth[1] * kT * clamp((0.7 - pale) / 0.3, 0, 1); c.gS = (P.grain[0] + (P.grain[1] - P.grain[0]) * dark) * (1 - 0.3 * neuK); c.cS = c.gS * P.chromaN; c.lut = lut;
  for (let x = 0; x < W; x++) { const f = clamp((x + 0.5) / S - 0.5, 0, w - 1.001); c.FI[x] = f | 0; c.FT[x] = f - c.FI[x]; }
  const out = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) fullRow(c, y, sh, out);
  return out;
}
