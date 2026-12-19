package icu.jiangjiangze.dafeiyunative;

import java.io.ByteArrayInputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.*;
import javax.imageio.ImageIO;
import static icu.jiangjiangze.dafeiyunative.VoxelRenderer.*;

public final class RendererCheck {
    private static void check(boolean ok, String why) { if (!ok) throw new AssertionError(why); }
    private static byte[] floor() {
        var v = new byte[GX * GY * GZ];
        for (int x=0;x<GX;x++) for (int z=0;z<GZ;z++) v[(x*GY+GRID_RY-1)*GZ+z] = MAT_GRASS;
        return v;
    }
    private static WorldSnapshot scene(byte[] v, List<EntityBlip> e, long time) {
        return new WorldSnapshot(0,0,0,.5,1.3,.5,0,10,time,20,20,"idle",v,e);
    }
    private static void shape(byte[] bytes,int w,int h) throws Exception {
        var img=ImageIO.read(new ByteArrayInputStream(bytes));
        check(img!=null && img.getWidth()==w && img.getHeight()==h,"PNG geometry");
    }
    private static void benchmark() throws Exception {
        var v=floor(); var old=scene(v,List.of(),1000);
        int n=25;
        for(int i=0;i<8;i++){var s=scene(v,List.of(),1000); renderFirstPersonPng(s); renderOverheadMapPng(s);}
        renderFirstPersonPng(old); renderOverheadMapPng(old);
        for(boolean reuse:new boolean[]{false,true}){
            long[] times=new long[n];
            for(int i=0;i<n;i++) {
                var s=reuse?old:scene(v,List.of(),1000);
                long t=System.nanoTime();renderFirstPersonPng(s);renderOverheadMapPng(s);times[i]=System.nanoTime()-t;
            }
            Arrays.sort(times);
            System.out.printf("%s pair median=%.3f ms p95=%.3f ms n=%d%n",reuse?"same-snapshot":"new-snapshot",times[n/2]/1e6,times[(int)Math.ceil(n*.95)-1]/1e6,n);
        }
    }
    public static void main(String[] args) throws Exception {
        if(args.length>0 && args[0].equals("bench")) { benchmark();return; }
        if(args.length>0 && args[0].equals("signature")) {
            for(long t:new long[]{1000,17000}) {
                var s=scene(floor(),List.of(new EntityBlip("pig","passive",2,0,9,10)),t);
                for(var png: List.of(renderFirstPersonPng(s),renderOverheadMapPng(s))) {
                    var digest=java.security.MessageDigest.getInstance("SHA-256");
                    var im=ImageIO.read(new ByteArrayInputStream(png));
                    for(int y=0;y<im.getHeight();y++) for(int x=0;x<im.getWidth();x++) {
                        int c=im.getRGB(x,y); digest.update((byte)(c>>16));digest.update((byte)(c>>8));digest.update((byte)c);
                    }
                    System.out.println(java.util.HexFormat.of().formatHex(digest.digest()));
                }
            }
            return;
        }
        var v=floor(); var e=new ArrayList<EntityBlip>();var day=scene(v,e,1000);var night=scene(v,e,17000);
        var ref=scene(v,List.of(),1000);
        Arrays.fill(v,MAT_LAVA);e.add(new EntityBlip("test","player",0,1,3,3));
        check(day.getVoxel(0,-1,0)==MAT_GRASS && day.entities.isEmpty(),"immutable source data");
        byte[] fpv=renderFirstPersonPng(day), map=renderOverheadMapPng(day);
        shape(fpv,240,144);shape(map,237,253);
        check(Arrays.equals(fpv,renderFirstPersonPng(ref)) && Arrays.equals(map,renderOverheadMapPng(ref)),"repeatable scene");
        check(!Arrays.equals(fpv,renderFirstPersonPng(night)),"new snapshot invalidates image");
        fpv[0]=0;map[0]=0;
        var shared=scene(floor(),List.of(),1000);
        var pool=Executors.newFixedThreadPool(4);
        try{
            var results = new ArrayList<Future<Boolean>>();
            for(int i=0;i<16;i++)results.add(pool.submit(()->Arrays.equals(renderFirstPersonPng(day),renderFirstPersonPng(shared)) && Arrays.equals(renderOverheadMapPng(day),renderOverheadMapPng(shared))));
            for (var r:results) check(r.get(10,TimeUnit.SECONDS),"independent buffers / concurrent reads");
        }finally{pool.shutdownNow();}
        System.out.println("PASS: PNG geometry, frozen input, repeatability, cache invalidation, isolated outputs and concurrent reads");
    }
}
