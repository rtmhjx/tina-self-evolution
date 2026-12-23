package net.tina.mobile;

/** Invalidates in-flight receipts when a host connection changes, including A -> B -> A. */
public final class SessionScopeGuard {
    private String scope;
    private long generation;
    public static final class Ticket {
        private final SessionScopeGuard owner;
        private final String scope;
        private final long generation;
        private Ticket(SessionScopeGuard owner, String scope, long generation) { this.owner=owner;this.scope=scope;this.generation=generation; }
    }
    public SessionScopeGuard(String scope) { this.scope=scope; }
    public synchronized Ticket capture() { return new Ticket(this,scope,generation); }
    public synchronized boolean current(String activeScope) { return scope.equals(activeScope); }
    public synchronized boolean current(Ticket ticket, String activeScope) {
        return ticket != null && ticket.owner==this && ticket.generation==generation && ticket.scope.equals(scope) && current(activeScope);
    }
    public synchronized void invalidate() { generation++; }
    public synchronized boolean rebind(String activeScope) {
        if (current(activeScope)) return false;
        scope=activeScope;generation++;return true;
    }
}
