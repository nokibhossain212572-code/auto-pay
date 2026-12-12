package com.autopay.smsmanager;
import android.content.Context;
import org.json.JSONObject;
import java.io.*;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
final class ApiClient {
    static final String BASE = "https://auto-pay-pro-api.nokibhossain212572.workers.dev";
    static JSONObject post(Context c, String path, JSONObject body, boolean paired) throws Exception { return request(c,"POST",path,body,paired,12000,20000); }
    static JSONObject postFast(Context c, String path, JSONObject body, boolean paired) throws Exception { return request(c,"POST",path,body,paired,1500,3500); }
    static JSONObject get(Context c, String path) throws Exception { return request(c,"GET",path,null,true,12000,20000); }
    private static JSONObject request(Context c,String method,String path,JSONObject body,boolean paired,int connectTimeout,int readTimeout) throws Exception {
        HttpURLConnection conn=(HttpURLConnection)new URL(BASE+path).openConnection();
        conn.setRequestMethod(method); conn.setConnectTimeout(connectTimeout); conn.setReadTimeout(readTimeout);
        conn.setRequestProperty("Accept","application/json");
        if(paired){String token=TokenVault.get(c); if(token==null||token.isEmpty()) throw new IOException("এই ফোনটি Pair করা নেই"); conn.setRequestProperty("X-SMS-Device-Token",token);}
        if(body!=null){conn.setDoOutput(true);conn.setRequestProperty("Content-Type","application/json; charset=utf-8");try(OutputStream out=conn.getOutputStream()){out.write(body.toString().getBytes(StandardCharsets.UTF_8));}}
        int code=conn.getResponseCode(); InputStream stream=code>=200&&code<400?conn.getInputStream():conn.getErrorStream();
        StringBuilder sb=new StringBuilder(); if(stream!=null)try(BufferedReader br=new BufferedReader(new InputStreamReader(stream,StandardCharsets.UTF_8))){String line;while((line=br.readLine())!=null)sb.append(line);}
        conn.disconnect(); JSONObject result=sb.length()==0?new JSONObject():new JSONObject(sb.toString());
        if(code<200||code>=300)throw new IOException("HTTP_"+code+" "+result.optString("error","API error")); return result;
    }
}
