package net.tina.mobile;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Called under the session store lock: latest login intent wins per service, including logout. */
public final class LoginBatchGuard {
    private final Map<String,Long> generations=new LinkedHashMap<>();
    public static final class Ticket {
        private final LoginBatchGuard owner;
        private final String scope;
        private final Map<String,Long> generations;
        private Map<String,String> revisions;
        private boolean cancelled;
        private Ticket(LoginBatchGuard owner,String scope,Map<String,Long> generations,Map<String,String> revisions) {
            this.owner=owner;this.scope=scope;this.generations=generations;this.revisions=new LinkedHashMap<>(revisions);
        }
    }
    public Ticket begin(String scope,List<String> services,Map<String,String> revisions) {
        Map<String,Long> captured=new LinkedHashMap<>();
        for(String id:services) {
            String key=scope+"\n"+id;
            long value=generations.getOrDefault(key,0L)+1;
            generations.put(key,value);captured.put(id,value);
        }
        return new Ticket(this,scope,captured,revisions);
    }
    public boolean current(Ticket ticket,String scope,Map<String,String> revisions) {
        if(ticket==null||ticket.owner!=this||ticket.cancelled||!ticket.scope.equals(scope))return false;
        for(String id:ticket.generations.keySet())
            if(!ticket.generations.get(id).equals(generations.get(scope+"\n"+id))
                ||!java.util.Objects.equals(ticket.revisions.get(id),revisions.get(id)))return false;
        return true;
    }
    public void committed(Ticket ticket,Map<String,String> revisions) { ticket.revisions=new LinkedHashMap<>(revisions); }
    public void cancel(Ticket ticket) { if(ticket!=null&&ticket.owner==this)ticket.cancelled=true; }
}
