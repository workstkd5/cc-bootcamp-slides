#!/usr/bin/env node
/**
 * スライド自動生成パイプライン
 *
 * Usage:
 *   node slides/engine/pipeline.js --brief slides/cc-bootcamp-brief.json --style stripe --slides 14 --name cc-bootcamp
 *
 * 処理フロー:
 *   1. brief.json を読み込む
 *   2. Claude API で image-design.json を自動生成
 *   3. Claude API で各スライドの HTML を自動生成
 *   4. Puppeteer でスクリーンショット → PNG 出力
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import puppeteer from "puppeteer";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "../..");

// ─── 環境変数ロード ────────────────────────────────────────────
function loadEnv() {
  const envPath = path.join(projectRoot, ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}
loadEnv();

// ─── 引数パース ────────────────────────────────────────────────
const args = process.argv.slice(2);
let briefPath = null, styleName = "stripe", slideCount = 14, deckName = "output", dryRun = false, appealType = "change";

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--brief") briefPath = args[++i];
  else if (args[i] === "--style") styleName = args[++i];
  else if (args[i] === "--slides") slideCount = parseInt(args[++i]);
  else if (args[i] === "--name") deckName = args[++i];
  else if (args[i] === "--appeal") appealType = args[++i]; // "change"（変化訴求）or "result"（実績訴求）
  else if (args[i] === "--dry-run") dryRun = true;
  else if (args[i] === "--help") {
    console.log("Usage: node pipeline.js --brief <json> [--style stripe] [--slides 14] [--name output] [--appeal change|result] [--dry-run]");
    process.exit(0);
  }
}

if (!briefPath) { console.error("Error: --brief is required"); process.exit(1); }

const APPEAL_DESCRIPTIONS = {
  change: "B案・初心者変化訴求。「プログラミング未経験でも7日で変われる」をベースに、信頼形成パートで実績を組み込む。ターゲットが自分ごと化しやすい順番を優先する。",
  result: "A案・実績訴求。「現役で月4,500万円を稼ぐプレイヤーが教える」という権威と実績をベースに、スキルの希少性と先行者優位を押し出す。",
};
const appealDesc = APPEAL_DESCRIPTIONS[appealType] || APPEAL_DESCRIPTIONS.change;

const STYLE_DESCRIPTIONS = {
  stripe:   "Stripe風。純白背景＋ダークネイビー文字＋パープル(#635BFF)アクセント。余白豊富、数字を大きく見せる",
  mckinsey: "McKinsey風。ダークネイビー背景＋白文字＋ゴールドアクセント。データ重視、権威感",
  apple:    "Apple風。ミニマル、大きな余白、モノトーン＋1色アクセント。ドラマチックな余白",
  notion:   "Notion風。白＋グレー系、赤アクセント。読みやすさ最優先",
  figma:    "Figma風。ダーク背景＋パープル・ティール・グリーン。モダン、クリエイティブ",
  netflix:  "Netflix風。黒背景＋赤アクセント。ドラマチック、高コントラスト",
};

const styleDesc = STYLE_DESCRIPTIONS[styleName] || STYLE_DESCRIPTIONS.stripe;

// ─── Phase 0: brief → スタイル提案 (Claude API) ───────────────
async function proposeStyles(brief, client) {
  console.log("\n[Phase 0] briefを分析してスタイルを提案中...");

  const styleList = Object.entries(STYLE_DESCRIPTIONS)
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");

  const message = await client.messages.create({
    model: "claude-opus-4-5",
    max_tokens: 1000,
    messages: [{
      role: "user",
      content: `以下のサービスbriefを読んで、最も合うデザインスタイルを3つ選んでください。

## brief
${JSON.stringify(brief, null, 2)}

## 選択肢
${styleList}

## 出力フォーマット（このフォーマットのみ、余計な説明なし）
1. [スタイル名] — [30字以内の理由]
2. [スタイル名] — [30字以内の理由]
3. [スタイル名] — [30字以内の理由]`
    }],
  });

  const text = message.content[0].text.trim();
  console.log("\n── スタイル候補 ─────────────────────────");
  console.log(text);
  console.log("─────────────────────────────────────────");

  const lines = text.split("\n").filter(l => /^\d\./.test(l.trim()));
  const styles = lines.map(l => {
    const match = l.match(/^\d\.\s*(\S+)/);
    return match ? match[1].replace(/[^a-z]/g, "") : null;
  }).filter(Boolean);

  const answer = await askUser("\n番号を入力してください（1/2/3）: ");
  const idx = parseInt(answer.trim()) - 1;
  const chosen = styles[idx] || styles[0];
  console.log(`\n→ スタイル確定: ${chosen}\n`);
  return chosen;
}

function askUser(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(question, answer => {
      rl.close();
      resolve(answer);
    });
  });
}

// ─── Phase 1: brief → image-design.json (Claude API) ──────────
async function generateDesign(brief, client, appealType = "change") {
  console.log("\n[Phase 1] Claude API でスライド設計を生成中...");

  const prompt = `あなたはプロの販売セミナースライドデザイナーです。
以下のサービス情報を元に、セミナーでそのまま販売できるレベルのスライドデッキ設計を生成してください。

## サービス情報
${JSON.stringify(brief, null, 2)}

## 設計方針
- 訴求軸：${appealDesc}
- スタイル：${styleName}（${styleDesc}）
- ターゲット：PCで作業している人・副業に興味がある人・AI初心者。「自分にも関係ある」「自分にもできそう」と感じさせることを最優先する
- 情報の網羅性より「販売導線としての流れ」を優先する。仕様書の情報をそのまま並べない

## スライド構成（この11ステップを${slideCount}枚に割り当てる）
各ステップに1〜2枚を割り当て、合計${slideCount}枚になるよう調整すること。

STEP 1【問題提起】「毎回同じPC作業に時間を使っていませんか？」初心者が「あるある」と思える日常の悩みを言語化する
STEP 2【未来提示】「Claude Codeで、繰り返し作業を自動化できる」解決できた後の具体的な未来イメージを見せる
STEP 3【機会損失・希少性】「Claude Codeを使いこなしている日本人は0.1%未満」今動くべき理由・先行者優位を示す
STEP 4【信頼形成・実績】講師の実績を具体的な数字で見せる。みかみ（月商5億）・佐藤将司（月給12万→月商4,500万）
STEP 5【サービス紹介】本質のClaude Code完全攻略7dayブートキャンプの概要。「7日間・オンライン・実践型」
STEP 6【カリキュラム】13テーマの具体的な内容。「こんなことができるようになる」という期待感を作る
STEP 7【特典提示】社内システム12種・1on1・補講サポート。受け取る価値総額248万円を印象づける
STEP 8【価格提示】248万円相当→198,000円のアンカリング。1日251円・分割払いの補足で心理的ハードルを下げる
STEP 9【不安解消・FAQ】未経験OK・忙しくてもOK・元が取れる・他と何が違うか。購入障壁を1つずつ潰す
STEP 10【申込後の流れ】購入→予習→ブートキャンプ→補講。7日後にシステムが完成するイメージを持たせる
STEP 11【CTA】今すぐ申し込む。限定割引・緊急性・「0.1%の側に立つか、99.9%のままか」の二択で決断を促す

## purpose の書き方（最重要）
- 悪い例: "表紙"
- 良い例: "STEP1の問題提起。「毎日同じ作業を繰り返している」という初心者の日常を3つのカードで言語化し、『これ自分だ』という共感を引き出す。チェックボックス形式で視聴者に問いかける構成。暗い雰囲気で問題の重さを表現する。"
- 必ず「何を」「どう見せるか」「視聴者にどんな感情を与えるか」を書く

## 出力フォーマット
\`\`\`json
{
  "type": "series",
  "style_base": "${styleName}",
  "appeal_type": "${appealType}",
  "preset": "video-slide",
  "images": [
    {
      "step": 1,
      "purpose": "...",
      "text": {
        "main": "メインタイトル（短く・強く・1〜2行）",
        "sub": "サブタイトル（任意）",
        "other": ["要素1", "要素2", "要素3"]
      }
    }
  ]
}
\`\`\`

JSONのみ出力してください。説明文は不要です。`;

  const message = await client.messages.create({
    model: "claude-opus-4-5",
    max_tokens: 8000,
    messages: [{ role: "user", content: prompt }],
  });

  const text = message.content[0].text;
  const jsonMatch = text.match(/```json\n([\s\S]*?)\n```/) || text.match(/(\{[\s\S]*\})/);
  if (!jsonMatch) throw new Error("Claude APIのレスポンスからJSONを抽出できませんでした");

  const design = JSON.parse(jsonMatch[1]);
  console.log(`  → ${design.images.length}枚のスライド設計を生成`);
  return design;
}

// ─── Phase 2: slide spec → HTML (Claude API) ──────────────────
async function generateSlideHTML(slideSpec, slideIndex, totalSlides, design, client, appealType = "change") {
  const purpose = slideSpec.purpose || "";
  const hasBeforeAfter = purpose.includes("Before") || purpose.includes("before") || purpose.includes("対比") || purpose.includes("ビフォー");
  const hasPricing = purpose.includes("価格") || purpose.includes("円") || (slideSpec.text?.main || "").includes("円");
  const hasCTA = purpose.includes("行動") || purpose.includes("CTA") || purpose.includes("クロージング") || purpose.includes("申し込");

  const prompt = `あなたは「スキルプラス」の1期生募集セミナー販売スライドを作るプロデザイナーです。

## 訴求方針（全スライド共通）
${appealType === "result"
    ? "A案・実績訴求。権威と実績を前面に出す。数字のインパクトを最優先する。"
    : "B案・初心者変化訴求（基本方針）。「自分にも関係ある」「自分にもできそう」と初心者が感じられる言葉・レイアウトを選ぶ。信頼形成パートのみ実績を強く見せる。難しそう・自分には無理そうという印象を与えない。"}

## スライド仕様
- スライド番号: ${slideIndex + 1} / ${totalSlides}${slideSpec.step ? ` (STEP ${slideSpec.step})` : ""}
- purpose（設計意図）: ${slideSpec.purpose}
- メインテキスト: ${slideSpec.text?.main || ""}
- サブテキスト: ${slideSpec.text?.sub || ""}
- その他要素: ${JSON.stringify(slideSpec.text?.other || [])}

## 必須：<head>に必ず含めること
\`\`\`html
<meta name="viewport" content="width=1920, height=1080">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.0/css/all.min.css">
<link href="https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400;700;900&display=swap" rel="stylesheet">
\`\`\`

## レイアウト制約（最重要・必ず守ること）
- body と .slide は必ず width:1920px; height:1080px; overflow:hidden; にする
- .slide は display:flex; flex-direction:column; にする
- コンテンツエリアには flex:1; min-height:0; を使って残りの高さを必ず埋める
- 子要素が多くてスペースが足りない場合は font-size を小さくして収める。絶対にはみ出させない
- グリッドレイアウトを使う場合は行高を明示するか flex:1 で埋める

必須CSSスケルトン（このまま使うこと）:
\`\`\`css
* { margin: 0; padding: 0; box-sizing: border-box; }
body {
  font-family: "Noto Sans JP", "Helvetica Neue", Arial, sans-serif;
  width: 1920px; height: 1080px; overflow: hidden;
  background: #0D1117;
}
.slide {
  width: 1920px; height: 1080px; position: relative;
  padding: 60px 100px;
  display: flex; flex-direction: column;
}
\`\`\`

## デザイントークン（全スライド共通・変更禁止）
- 背景: #0D1117
- カード背景: #161B27
- カードボーダー: 1px solid rgba(255,255,255,0.10)
- カードborder-radius: 20px
- メインテキスト: rgba(255,255,255,0.92)
- サブテキスト: rgba(255,255,255,0.50)
- アクセントオレンジ: #F97316
- アクセントブルー: #2563EB
- アクセントグリーン: #22C55E
- カードtop border: border-top: 8px solid [アクセントカラー]
- セクション間gap: 24px〜36px

## 固定配置（全スライド共通）
- 右上ロゴ：「スキルプラス」(position:absolute; top:36px; right:56px; font-size:28px; font-weight:900; color:rgba(255,255,255,0.92))
- スライド番号：右下 (position:absolute; bottom:36px; right:56px; font-size:18px; opacity:0.4; color:rgba(255,255,255,0.92))

## タイポグラフィスケール
- タイトル: font-size:72〜100px; font-weight:900; line-height:1.15; color:rgba(255,255,255,0.92)
- アクセント語: color:#F97316
- カード内見出し: font-size:40〜52px; font-weight:900
- カード内本文: font-size:26〜32px; color:rgba(255,255,255,0.50)
- バッジ・ラベル: font-size:22〜28px; font-weight:700

## アイコンの使い方（Font Awesome 6 を使う。SVGを自作しない）
- 時計：<i class="fa-regular fa-clock"></i>
- カレンダー：<i class="fa-regular fa-calendar"></i>
- チェック：<i class="fa-solid fa-check"></i>
- ユーザー：<i class="fa-solid fa-user"></i>
- 円グラフ：<i class="fa-solid fa-chart-pie"></i>
- 稲妻：<i class="fa-solid fa-bolt"></i>
- 星：<i class="fa-solid fa-star"></i>
- 矢印右：<i class="fa-solid fa-arrow-right"></i>
- 円形枠アイコン例：<div style="width:100px;height:100px;border-radius:50%;border:4px solid #2563EB;display:flex;align-items:center;justify-content:center;font-size:40px;color:#2563EB;"><i class="fa-regular fa-clock"></i></div>

## カードコンポーネント（再利用パターン）
- 通常カード: background:#161B27; border:1px solid rgba(255,255,255,0.10); border-top:8px solid #2563EB; border-radius:20px; padding:36px 52px;
- 強調カード: background:linear-gradient(135deg,#1E293B,#334155); border:3px solid #F97316; border-radius:20px;
- バッジ: background:#F97316; color:white; border-radius:6px; padding:8px 24px; font-size:22px; font-weight:700;
- チェックアイコン: width:68px;height:68px;background:#22C55E;border-radius:50%;display:flex;align-items:center;justify-content:center; color:white;font-size:32px;

${hasBeforeAfter ? `## Before→After（このスライド）
- 全体を横2分割（flex or grid 50/50）
- 左: background:#1F2937; color:rgba(255,255,255,0.92); 問題テキスト
- 右: background:rgba(34,197,94,0.15); border:2px solid #22C55E; 解決テキスト
- 境界に矢印（fa-arrow-right、color:#F97316、font-size:48px）
` : ""}

${hasPricing ? `## 価格（このスライド）
- 取り消し線定価: color:rgba(255,255,255,0.35); font-size:42px; text-decoration:line-through
- 大きな価格: font-size:130px; font-weight:900; color:#F97316
- 補足テキスト: color:rgba(255,255,255,0.65); font-size:28〜32px
` : ""}

${hasCTA ? `## CTA（このスライド）
- 大きなメッセージ: font-size:96〜110px; font-weight:900; color:rgba(255,255,255,0.92)
- CTAボタン: background:#F97316; padding:28px 100px; border-radius:8px; font-size:36px; font-weight:700; color:white
` : ""}

## 出力
完全なHTMLファイル（<!DOCTYPE html>〜</html>）のみ。説明文不要。

HTMLのみ出力してください：`;

  const message = await client.messages.create({
    model: "claude-opus-4-5",
    max_tokens: 6000,
    messages: [{ role: "user", content: prompt }],
  });

  let html = message.content[0].text.trim();
  if (html.startsWith("```html")) html = html.slice(7);
  if (html.startsWith("```")) html = html.slice(3);
  if (html.endsWith("```")) html = html.slice(0, -3);
  return html.trim();
}

function getColorPalette(style) {
  const palettes = {
    stripe:   "\n  背景: #FFFFFF, メイン文字: #0A2540, アクセント: #635BFF",
    mckinsey: "\n  背景: #051C2C, メイン文字: #FFFFFF, アクセント: #B5985A",
    apple:    "\n  背景: #FFFFFF, メイン文字: #1D1D1F, アクセント: #0071E3",
    notion:   "\n  背景: #FFFFFF, メイン文字: #37352F, アクセント: #EB5757",
    figma:    "\n  背景: #1E1E1E, メイン文字: #FFFFFF, アクセント: #A259FF",
    netflix:  "\n  背景: #141414, メイン文字: #FFFFFF, アクセント: #E50914",
  };
  return palettes[style] || palettes.stripe;
}

// ─── Phase 3: HTML → PNG (Puppeteer) ──────────────────────────
async function screenshotHTML(htmlFiles, outDir) {
  console.log("\n[Phase 3] Puppeteer でスクリーンショット中...");
  fs.mkdirSync(outDir, { recursive: true });

  const browser = await puppeteer.launch({ headless: true });
  const page = await browser.newPage();
  await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 });

  for (let i = 0; i < htmlFiles.length; i++) {
    const { file, index } = htmlFiles[i];
    const outPath = path.join(outDir, `slide-${index + 1}.png`);
    await page.goto(`file://${path.resolve(file)}`, { waitUntil: "networkidle0" });
    await page.screenshot({ path: outPath, type: "png" });
    console.log(`  [${index + 1}/${htmlFiles.length}] → slide-${index + 1}.png`);
  }

  await browser.close();
}

// ─── メイン ───────────────────────────────────────────────────
async function main() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error([
      "Error: ANTHROPIC_API_KEY が設定されていません。",
      "",
      ".env ファイルに以下を追加してください:",
      "  ANTHROPIC_API_KEY=sk-ant-...",
      "",
      "APIキーの取得: https://console.anthropic.com/",
    ].join("\n"));
    process.exit(1);
  }

  const brief = JSON.parse(fs.readFileSync(briefPath, "utf-8"));
  const client = new Anthropic({ apiKey });

  // Phase 0: --style未指定のときClaudeがスタイルを提案
  if (!args.includes("--style")) {
    styleName = await proposeStyles(brief, client);
  }

  const htmlDir = path.join(projectRoot, "slides/html", deckName);
  const outDir = path.join(projectRoot, "slides/output", deckName);
  const designPath = path.join(projectRoot, `slides/${deckName}-design.json`);
  fs.mkdirSync(htmlDir, { recursive: true });

  // Phase 1: 設計生成
  const design = await generateDesign(brief, client, appealType);
  fs.writeFileSync(designPath, JSON.stringify(design, null, 2), "utf-8");
  console.log(`  設計ファイルを保存: ${designPath}`);

  if (dryRun) {
    console.log("\n--- DRY RUN: HTML生成・スクリーンショットをスキップ ---");
    console.log("生成される設計:");
    design.images.forEach((img, i) => console.log(`  Slide ${i+1}: ${img.text?.main}`));
    return;
  }

  // Phase 2: HTML生成
  console.log("\n[Phase 2] 各スライドのHTMLを生成中...");
  const htmlFiles = [];

  for (let i = 0; i < design.images.length; i++) {
    const spec = design.images[i];
    console.log(`  [${i + 1}/${design.images.length}] ${spec.text?.main || `Slide ${i+1}`}`);
    const html = await generateSlideHTML(spec, i, design.images.length, design, client, appealType);
    const htmlPath = path.join(htmlDir, `slide-${String(i + 1).padStart(2, "0")}.html`);
    fs.writeFileSync(htmlPath, html, "utf-8");
    htmlFiles.push({ file: htmlPath, index: i });
    // レート制限対策
    if (i < design.images.length - 1) await new Promise(r => setTimeout(r, 1000));
  }
  console.log(`  → ${htmlFiles.length}枚のHTMLを生成`);

  // Phase 3: スクリーンショット
  await screenshotHTML(htmlFiles, outDir);

  console.log(`\n完了！`);
  console.log(`  設計ファイル: ${designPath}`);
  console.log(`  HTML: ${htmlDir}`);
  console.log(`  PNG出力: ${outDir}`);
  console.log(`\n  open ${outDir}`);
}

main().catch(err => { console.error("Fatal:", err.message); process.exit(1); });
