package net.tina.mobile;

import java.io.InputStream;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;

/** A service refusal can end one outbox item without invalidating the whole connection. */
final class SyncHttpFailure extends Exception {
    final int status;final String code;
    SyncHttpFailure(int status,String code){this.status=status;this.code=code;}
    static SyncHttpFailure read(int status,InputStream stream) {
        String code="";
        try(InputStream input=stream;ByteArrayOutputStream output=new ByteArrayOutputStream()) {
            if(input!=null) {
                byte[] bytes=new byte[1024];int size;
                while((size=input.read(bytes))>=0){if(output.size()+size>16384)break;output.write(bytes,0,size);}
                code=new JSONObject(output.toString(StandardCharsets.UTF_8.name())).optString("error","");
            }
        } catch(Exception ignored) { }
        return new SyncHttpFailure(status,code);
    }
    String terminalState() {
        return status==403&&"private_media_full_required".equals(code)?"media_denied":null;
    }
}
