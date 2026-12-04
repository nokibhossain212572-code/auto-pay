# MobCash · Servcul CashdeskBotAPI Integration

এই প্যাকেজে আপনার আপলোড করা `Ultra-Premium Fintech Vault Balance Card.html`-এর UI রাখা হয়েছে এবং mock player verification/deposit/payout অংশগুলোকে Servcul API-র server-side gateway-তে যুক্ত করা হয়েছে। মূল HTML আলাদা করে overwrite করা হয়নি।

## PDF অনুযায়ী API
- `GET /Users/{userId}` — Player lookup ও নাম যাচাই
- `POST /Deposit/{userId}/Add` — Deposit
- `POST /Deposit/{userId}/Payout` — Payout; `success=true` এবং বৈধ `summa` না এলে সফল দেখাবে না
- `GET /Cashdesk/{cashdeskid}/Balance` — Cashdesk balance
- `confirm = MD5(userId:hash)`
- Request signature server-side SHA256 + MD5 + SHA256 দিয়ে তৈরি হয়

## চালানোর ধাপ
1. Node.js 18+ ইনস্টল থাকা সার্ভারে এই ফোল্ডার আপলোড করুন।
2. `npm install` চালান।
3. Hosting-এর Environment Variables-এ `.env.example`-এর সব মান সেট করুন: `SERVCUL_HASH`, `SERVCUL_CASHIERPASS`, `SERVCUL_LOGIN`, `SERVCUL_CASHDESKID`, `APP_ACCESS_KEY`। `APP_ACCESS_KEY`-এর জন্য লম্বা random secret ব্যবহার করুন।
4. Start command: `npm start`
5. অ্যাপ খুলে **API** সেটিংসে আপনার সার্ভারের URL এবং `APP_ACCESS_KEY` দিন। এরপর **Check Servcul Connection & Cashdesk Balance** চাপুন।

## নিরাপত্তা ও গুরুত্বপূর্ণ সীমাবদ্ধতা
- Servcul-এর আসল `hash`, `cashierpass`, `login`, `cashdeskid` HTML/Browser-এ রাখা হয় না; শুধু server environment-এ থাকবে।
- এই standalone HTML-এ Telegram user authentication বা role-based wallet ownership ছিল না। এই প্যাকেজের `APP_ACCESS_KEY` হলো single-operator gateway guard; এটিকে কোনো public multi-user wallet system হিসেবে ব্যবহার করবেন না। বহু ব্যবহারকারীর production Mini App-এ Telegram `initData` যাচাই ও প্রতি-ব্যবহারকারী authorization যুক্ত করতে হবে।
- `login` PDF-এ credential হিসেবে চাওয়া হয়েছে; প্রদত্ত request signature/body উদাহরণে login field ব্যবহার করা হয়নি। এটি environment-এ রাখা হয়, কিন্তু API-র অপ্রদর্শিত কোনো login call অনুমান করে বানানো হয়নি।
- PDF-এর সাধারণ ধাপের `Userid` বনাম উদাহরণের `userid` casing আলাদা। উদাহরণের signature string-এ lowercase `userid` আছে; সেই উদাহরণ অনুসরণ করা হয়েছে। Servcul যদি অন্য casing চায়, তাদের নিশ্চিত করতে হবে।
- বাস্তব Servcul account credentials ছাড়া live transaction পরীক্ষা করা যায়নি।
- HTML-এর পূর্বের mock initial balance ও sample transaction rows সরানো হয়েছে; নতুন local storage namespace ব্যবহার করা হয়েছে যাতে পুরোনো demo state পুনরায় লোড না হয়।
