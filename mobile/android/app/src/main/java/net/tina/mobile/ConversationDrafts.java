package net.tina.mobile;

/** A captured composer target survives UI rebuilds; outgoing data never takes a later target. */
public final class ConversationDrafts {
    public interface Store { String read(String key); void write(String key,String value); }
    private final Store store;
    public ConversationDrafts(Store store) { this.store=store; }
    public String read(String target) { return store.read("text:"+target); }
    public void save(String target,String text) { store.write("text:"+target,text); }
    public static final class Ticket {
        public final String target,endpoint,caption;
        public Ticket(String target,String endpoint,String caption) { this.target=target;this.endpoint=endpoint;this.caption=caption; }
        public boolean current(String active) { return !target.isEmpty()&&target.equals(active); }
    }
    public boolean clearIfUnchanged(Ticket ticket,String active,String currentText) {
        if(!ticket.current(active)||!ticket.caption.equals(currentText))return false;
        save(ticket.target,"");return true;
    }
}
