# Auto Pay Backend — প্রাথমিক সেটআপ

এই ফোল্ডারটি Mini App-এর জন্য নিরাপদ Backend-এর প্রাথমিক কাঠামো।

## এখন যা আছে
- Express সার্ভার
- `/api/health` স্বাস্থ্য পরীক্ষা
- গোপন API তথ্য `.env` / Render Environment Variables-এ রাখার ব্যবস্থা
- `.env` GitHub-এ আপলোড হওয়া ঠেকাতে `.gitignore`

## গুরুত্বপূর্ণ
এখনও কোনো Deposit বা Withdraw চালু করা হয়নি। কোম্পানির ডকুমেন্টে `login` কোথায় পাঠাতে হবে এবং `sign` হেডারের সঠিক নিয়ম নিশ্চিত নয়। ভুল অনুমান করে পেমেন্ট চালু করলে টাকা/অ্যাকাউন্টে সমস্যা হতে পারে।

## চালানোর নিয়ম
1. Node.js 20 বা তার নতুন সংস্করণ ব্যবহার করুন।
2. `npm install`
3. `.env.example` কপি করে `.env` বানান।
4. কোম্পানির দেওয়া গোপন মানগুলো শুধু `.env`-এ দিন।
5. `npm start`

## Render
- New → Web Service
- GitHub repository: `auto-pay`
- Root Directory: `auto-pay-backend` (যদি এই ফোল্ডার repository-তে থাকে)
- Build Command: `npm install`
- Start Command: `npm start`
- Environment-এ `.env.example`-এর key-গুলো আলাদা করে যোগ করুন।

**কখনোই** `CASHDESK_HASH`, `CASHDESK_PASS` বা অন্য গোপন মান HTML/JavaScript-এ রাখবেন না বা GitHub-এ commit করবেন না।
