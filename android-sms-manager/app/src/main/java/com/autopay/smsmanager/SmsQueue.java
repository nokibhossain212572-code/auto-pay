package com.autopay.smsmanager;
import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONObject;
final class SmsQueue {
    private static final String PREFS="sms_queue";
    static synchronized void enqueue(Context c,String provider,String raw)throws Exception{
        SharedPreferences p=c.getSharedPreferences(PREFS,Context.MODE_PRIVATE);JSONArray old=new JSONArray(p.getString("items","[]"));
        JSONObject item=new JSONObject();item.put("provider",provider);item.put("raw_message",raw);item.put("queued_at",System.currentTimeMillis());old.put(item);
        JSONArray bounded=new JSONArray();int start=Math.max(0,old.length()-100);for(int i=start;i<old.length();i++)bounded.put(old.getJSONObject(i));
        p.edit().putString("items",bounded.toString()).apply();
    }
    static synchronized void flush(Context c)throws Exception{
        SharedPreferences p=c.getSharedPreferences(PREFS,Context.MODE_PRIVATE);JSONArray items=new JSONArray(p.getString("items","[]")),remaining=new JSONArray();
        for(int i=0;i<items.length();i++){JSONObject item=items.getJSONObject(i);try{ApiClient.post(c,"/api/sms-bridge/verify",item,true);}
            catch(Exception e){if(e.getMessage()!=null&&e.getMessage().startsWith("HTTP_422"))continue;remaining.put(item);for(int j=i+1;j<items.length();j++)remaining.put(items.getJSONObject(j));break;}}
        p.edit().putString("items",remaining.toString()).apply();
    }
}
