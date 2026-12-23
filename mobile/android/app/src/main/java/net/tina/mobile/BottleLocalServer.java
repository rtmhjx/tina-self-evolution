package net.tina.mobile;
/** Compatibility constructor only; page transport is owned by WorldPageServer. */
final class BottleLocalServer extends WorldPageServer {
    BottleLocalServer(Settings settings) throws Exception {super(settings,"/v1/bottle","x-bottle");}
}
