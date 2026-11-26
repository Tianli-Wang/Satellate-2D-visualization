/* 三维展示使用的纯数学函数：坐标来自本项目解析模型，不依赖浏览器或渲染库。
 * 长度统一除以配置中的地球半径（km），使地球赤道半径为 1，避免大数精度损失。
 * 世界轴保持 ECEF 定义：X 指向格林尼治赤道、Y 指向东经 90°、Z 指向北极。 */
(function(root) {
    'use strict';
    const radians = value => value * Math.PI / 180;
    const sub = (a,b) => a.map((v,i)=>v-b[i]);
    const dot = (a,b) => a.reduce((sum,v,i)=>sum+v*b[i],0);
    const cross = (a,b) => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
    const unit = a => {const n=Math.hypot(...a);return a.map(v=>v/(n||1));};

    function satellite(c, scenario, time, id, offset=0) {
        const plane=Math.floor(id/c.satellites_per_plane),slot=id%c.satellites_per_plane;
        const radius=c.earth_radius_km+c.altitude_km;
        const raan=2*Math.PI*plane/c.planes, inc=radians(c.inclination_deg);
        const angle=2*Math.PI*slot/c.satellites_per_plane+
            2*Math.PI*c.phase_factor*plane/(c.planes*c.satellites_per_plane)+
            Math.sqrt(c.mu_km3_s2/radius**3)*time+offset;
        const x=Math.cos(raan)*Math.cos(angle)-Math.sin(raan)*Math.cos(inc)*Math.sin(angle);
        const y=Math.sin(raan)*Math.cos(angle)+Math.cos(raan)*Math.cos(inc)*Math.sin(angle);
        const z=Math.sin(inc)*Math.sin(angle);
        const rotation=radians(scenario.initial_greenwich_angle_deg??0)+(scenario.earth_rotation_rate??7.2921150e-5)*time;
        const scale=radius/c.earth_radius_km;
        return [(Math.cos(rotation)*x+Math.sin(rotation)*y)*scale,
            (-Math.sin(rotation)*x+Math.cos(rotation)*y)*scale,z*scale];
    }

    function ground(station, earthRadius=6378.137) {
        // 与 GroundStation.ecef_m 一致：城市采用 WGS84 椭球地理纬度，不能当作球面纬度。
        const lat=radians(Number(station.latitude_deg)),lon=radians(Number(station.longitude_deg));
        const f=1/298.257223563,e2=f*(2-f),n=6378.137/Math.sqrt(1-e2*Math.sin(lat)**2);
        const h=Number(station.altitude_km??0);
        return [(n+h)*Math.cos(lat)*Math.cos(lon)/earthRadius,
            (n+h)*Math.cos(lat)*Math.sin(lon)/earthRadius,(n*(1-e2)+h)*Math.sin(lat)/earthRadius];
    }

    function perspective(aspect, near=.05, far=100) {
        const f=1/Math.tan(Math.PI/8);
        return [f/aspect,0,0,0, 0,f,0,0, 0,0,(far+near)/(near-far),-1, 0,0,2*far*near/(near-far),0];
    }

    function lookAt(eye,target=[0,0,0]) {
        // 正对极点时 Z 轴与视线平行，改用 Y 轴作临时上方向，避免相机基退化。
        const z=unit(sub(eye,target)),up=Math.abs(z[2])>.999?[0,1,0]:[0,0,1];
        const x=unit(cross(up,z)),y=cross(z,x);
        // WebGL 矩阵采用列主序，最后一列为视图平移。
        return [x[0],y[0],z[0],0,x[1],y[1],z[1],0,x[2],y[2],z[2],0,-dot(x,eye),-dot(y,eye),-dot(z,eye),1];
    }

    function multiply(a,b) {
        const result=Array(16).fill(0);
        for(let col=0;col<4;col++)for(let row=0;row<4;row++)for(let k=0;k<4;k++)result[col*4+row]+=a[k*4+row]*b[col*4+k];
        return result;
    }

    function project(point,matrix,width,height) {
        const p=[...point,1],clip=[0,0,0,0];
        for(let row=0;row<4;row++)for(let k=0;k<4;k++)clip[row]+=matrix[k*4+row]*p[k];
        if(clip[3]<=0||Math.abs(clip[2])>clip[3])return null;
        return {x:(clip[0]/clip[3]+1)*width/2,y:(1-clip[1]/clip[3])*height/2,depth:clip[2]/clip[3]};
    }

    function occluded(point,eye,axes=[1,1,1-1/298.257223563]) {
        // 检查视线段与地球椭球的交点；只隐藏目标之前的交点，保留近侧地面节点。
        const origin=eye.map((v,i)=>v/axes[i]),target=point.map((v,i)=>v/axes[i]);
        const d=sub(target,origin),a=dot(d,d),b=2*dot(origin,d),c=dot(origin,origin)-1;
        const discriminant=b*b-4*a*c;
        if(discriminant<=0||a===0)return false;
        const t=(-b-Math.sqrt(discriminant))/(2*a);
        return t>0&&t<1-1e-5;
    }

    root.Leo3DMath={satellite,ground,perspective,lookAt,multiply,project,occluded,unit};
    if(typeof module!=='undefined'&&module.exports)module.exports=root.Leo3DMath;
})(globalThis);
