# Bluebird Dubwise

奄美のシマウタバンド **Bluebird Amami** の全14曲を、ブラウザ上でダブミックスできるWebアプリです。
各曲6ステム（DRUMS / BASS / VOX / 三線 / ギター / その他）を自由にミュート・レベル調整でき、
チャンネルごとのリバーブ／ディレイ／バンドパスフィルター、マスターのディレイタイム（タップテンポ対応）、
SIREN / LASER / SCRATCH / BOOM の効果音パッドを備えています。

- パッドをタップでON/OFF、上下スワイプで量を調整
- TIMEパッドはタップでタップテンポ、スワイプで 50–1500ms 調整
- シェアボタン、ホーム画面への追加（PWA）対応
- サーバー不要の静的サイト（HTML / CSS / JavaScript のみ）

## ⚠️ 公開に関する注意（重要）

このリポジトリには **全14曲分のステム音源（84ファイル・約145MB）が含まれています**。
GitHub Pages で公開すると、アプリのページだけでなく **ステム音源ファイル自体も誰でもダウンロードできる状態** になります。
配信中のアルバムの音源であることを踏まえ、公開範囲は自己判断でお願いします。
限定公開にしたい場合は、音源だけをアクセス制限できるストレージに分ける構成に変更してください。

## GitHub Pages への公開手順

1. GitHub で新しいリポジトリを作成する（例: `bluebird-dubwise`）。Pages を無料で使う場合は **Public** にする。
2. このフォルダの中身をリポジトリに push する。

   ```bash
   git remote add origin https://github.com/<ユーザー名>/bluebird-dubwise.git
   git branch -M main
   git push -u origin main
   ```

   ※ 音源込みで約145MBあります。初回 push には少し時間がかかります。
   1ファイルの最大は約2.9MBなので、Git LFS は不要です。

3. GitHub のリポジトリ画面で **Settings → Pages** を開く。
4. **Build and deployment** の Source を **Deploy from a branch** にし、
   Branch を **main / (root)** に設定して Save する。
5. 数分待つと `https://<ユーザー名>.github.io/bluebird-dubwise/` で公開されます。

全ファイルが相対パス参照なので、サブパス（`/bluebird-dubwise/`）配下でもそのまま動きます。
独自ドメインを使いたい場合は Settings → Pages → Custom domain から設定できます。

## ローカルで動かす

音源の読み込み（fetch）を使うため、`file://` で直接開くのではなくHTTPサーバー経由で開いてください。

```bash
cd bluebird-dubwise-web
python3 -m http.server 8000
# ブラウザで http://localhost:8000/ を開く
```

## 構成

| ファイル | 内容 |
|---|---|
| `index.html` | 画面の骨格 |
| `style.css` | スタイル（縦向き／横向き両対応） |
| `app.js` | 再生エンジンとUIロジック |
| `stems/` | 軽量ステム84本（モノラル 22050Hz MP3、14曲×6ステム） |
| `assets/` | ロゴとPWAアイコン |
| `manifest.webmanifest` | PWAマニフェスト（ホーム画面追加対応） |
| `sw.js` | Service Worker（アプリ本体のみキャッシュ、ステムはキャッシュしない） |
| `.nojekyll` | GitHub Pages の Jekyll 処理を無効化 |

## 再生エンジンについて（保守時の注意）

再生まわりは実機で安定確認済みの方式を厳守しています。変更しないでください。

- 曲ごとにステムを遅延読み込みし、`decodeAudioData` でメモリに展開する
- 再生・シーク・一時停止からの再開は、常に全6ステムを同時 `BufferSource` 開始して同期を保つ
- 曲切替時に前曲のバッファを解放する
- ストリーミング再生や、再生中のオーディオグラフ組み替えはしない
  （過去にこれで再生が途切れる問題が発生した）
- エフェクトは加算タップ（REV/DLYセンド）と、常時接続フィルタ（BPF）の切替のみ

三線チャンネルは、長雲・ユバンカディ・ショドンでは `other` ステム、
それ以外の曲では `guitar` ステムに割り当てられています（ギターチャンネルはその逆）。
その他チャンネルは `piano` ステムです。
