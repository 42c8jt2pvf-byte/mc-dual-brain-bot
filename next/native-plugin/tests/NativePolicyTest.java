package icu.jiangjiangze.dafeiyunative;

public class NativePolicyTest {
    static int checks;
    static void check(boolean yes) { checks++; if (!yes) throw new AssertionError("case "+checks); }
    public static void main(String[] args) {
        check(!NativePolicy.writable(false,"test","test"));
        check(!NativePolicy.writable(true,"","world"));
        check(!NativePolicy.writable(true,"test","world"));
        check(NativePolicy.writable(true,"test","test"));
        for (String op : new String[]{"mine_block","place_block","farm_harvest_replant","plant_sapling","chest_store","chest_take"}) check(NativePolicy.MUTATING.contains(op));
        check(!NativePolicy.MUTATING.contains("emote"));
        check("player_not_found".equals(NativePolicy.followEnd(false,false,0,2,true)));
        check("player_other_world".equals(NativePolicy.followEnd(true,false,0,2,true)));
        check("follow_timeout".equals(NativePolicy.followEnd(true,true,6,2,true)));
        check("follow_timeout".equals(NativePolicy.followEnd(true,true,Double.NaN,2,true)));
        check("followed".equals(NativePolicy.followEnd(true,true,2,2,true)));
        check(null == NativePolicy.followEnd(true,true,7,2,false));
        check(!NativePolicy.numericOK("seconds",Double.POSITIVE_INFINITY));
        check(!NativePolicy.numericOK("count",1.5));
        check(!NativePolicy.numericOK("radius",17));
        check(NativePolicy.numericOK("radius",16));
        check(!NativePolicy.numericOK("distance",0));
        check(!NativePolicy.numericOK("x",3.1e7));
        check(!NativePolicy.OPS.contains("run_command"));
        System.out.println("NativePolicy: "+checks+" checks passed");
    }
}
