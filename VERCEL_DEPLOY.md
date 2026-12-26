# Publishing ChessCompanion to Vercel

## 1. Deploy to Vercel
1. Push this repository to GitHub.
2. Open [vercel.com/new](https://vercel.com/new) and import your repository.
3. Vercel reads `vercel.json` automatically:
   - **Framework Preset:** Vite
   - **Build Command:** `npm run build`
   - **Output Directory:** `dist`
4. Click **Deploy**.

## 2. Authorize Your Vercel Domain for Google Sign-In
1. Open the Firebase Console for project `gen-lang-client-0126258419`.
2. Go to **Authentication → Settings → Authorized domains**.
3. Click **Add domain** and paste your Vercel domain (e.g. `chesscompanion.vercel.app`).

## 3. Configure Your WalletVerse / Brave Wallet & APK Link
1. Visit your deployed site and sign in with `playzcurse@gmail.com`.
2. Click **Admin** in the top bar → **Wallet & Store** tab.
3. Paste your WalletVerse / Brave Wallet receiving addresses:
   - **EVM** (`0x...`) for ETH, USDT ERC-20, and USDC Polygon
   - **TRON** (`T...`) for USDT TRC-20
   - **Solana** for SOL
   - **Bitcoin** for BTC
   Checkout QR codes generate automatically from those addresses (or paste an `https://` link to your WalletVerse QR image).
4. Upload your built Android `.apk` (for example to a GitHub Release) and paste the `https://` download URL into **Android APK download URL**.
5. Click **Save store settings**.

## 4. Point the Android App to Your Vercel Domain (Optional)
Update `DEFAULT_PORTAL_URL` in `android-app/app/src/main/java/com/chesscompanion/mobile/LicenseManager.kt` to your Vercel URL before building your release APK so **Activate License Key** opens your own site.
