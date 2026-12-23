package net.tina.mobile;

import org.json.JSONObject;
import java.net.HttpURLConnection;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;

/** Requests remain bound to the captured private installation; never redirect to the owner channel. */
final class PrivateConversationClient {
    static JSONObject request(Settings.Connection connection,String method,String path,JSONObject body)throws Exception {
        if(!PrivateConversationScope.isPrivate(connection.endpoint))throw new IllegalArgumentException("请选择私人会话");
        HttpURLConnection call=CooHttp.open(connection,path);
        try {
            call.setConnectTimeout(8000);call.setReadTimeout(12000);call.setRequestMethod(method);
            call.setRequestProperty("Authorization","Bearer "+connection.token());
            if(body!=null) {
                byte[] raw=body.toString().getBytes(StandardCharsets.UTF_8);call.setDoOutput(true);
                call.setFixedLengthStreamingMode(raw.length);call.setRequestProperty("Content-Type","application/json");
                try(OutputStream output=call.getOutputStream()){output.write(raw);}
            }
            int status=call.getResponseCode();if(status/100!=2)throw new IllegalStateException("私人服务返回 "+status);
            try(InputStream input=call.getInputStream();ByteArrayOutputStream output=new ByteArrayOutputStream()) {
                byte[] raw=new byte[4096];int count;while((count=input.read(raw))>=0){if(output.size()+count>2*1024*1024)throw new IllegalStateException("回包过大");output.write(raw,0,count);}
                return new JSONObject(output.toString("UTF-8"));
            }
        } finally {call.disconnect();}
    }
}
