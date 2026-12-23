package net.tina.mobile;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

/** Conversation identity is independent of an installation's rotating credential. */
public final class PrivateSessionIdentity {
    private PrivateSessionIdentity(){}
    public static String endpoint(String origin,String cid,String endpointPath) throws Exception {
        URI uri=new URI(origin);
        if(!java.util.List.of("https","http").contains(uri.getScheme())||uri.getHost()==null||uri.getUserInfo()!=null||
            uri.getQuery()!=null||uri.getFragment()!=null||!(uri.getPath().isEmpty()||uri.getPath().equals("/"))||
            !cid.matches("cv_[a-f0-9]{32}")||!endpointPath.equals("/relay/private/"+cid))
            throw new IllegalArgumentException("私人会话地址不匹配");
        return origin.replaceAll("/+$","")+endpointPath;
    }
    public static String key(String endpoint,String issuer,String subject,String type,String bot) throws Exception {
        if(issuer.isEmpty()||subject.isEmpty()||bot.isEmpty()||!java.util.List.of("human","bot").contains(type))
            throw new IllegalArgumentException("私人会话主体不完整");
        MessageDigest hash=MessageDigest.getInstance("SHA-256");
        for(String value:new String[]{endpoint,issuer,subject,type,bot}) {
            byte[] bytes=value.getBytes(StandardCharsets.UTF_8);
            hash.update(java.nio.ByteBuffer.allocate(4).putInt(bytes.length).array());hash.update(bytes);
        }
        StringBuilder result=new StringBuilder("private-session:");for(byte b:hash.digest())result.append(String.format("%02x",b));
        return result.toString();
    }
}
