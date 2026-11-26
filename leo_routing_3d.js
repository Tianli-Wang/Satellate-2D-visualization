/* 三维渲染层：复用二维页面的侧栏与 leo_routing_adapter.js 的全部数据状态。
 * 使用浏览器内置 WebGL，不加载 CDN、地图瓦片、Three.js 或外部字体。
 * 主画布改为 WebGL 场景加透明 Canvas 标签层；二维页面的原文件不受影响。 */
(function() {
    'use strict';
    const M=globalThis.Leo3DMath;
    const gpuCanvas=document.createElement('canvas');
    gpuCanvas.id='globeCanvas';gpuCanvas.setAttribute('aria-label','三维地球、卫星与路由场景');
    container.insertBefore(gpuCanvas,canvas);
    const gl=gpuCanvas.getContext('webgl',{alpha:true,antialias:true,preserveDrawingBuffer:false});
    const status=document.getElementById('globeStatus');
    const oldDraw=draw;
    // 取消原地图加载后的二维重绘，防止图像异步完成时把平面地图盖到三维场景上。
    mapImage.removeEventListener('load',oldDraw);
    if(!gl){
        draw=function(){ctx.clearRect(0,0,viewportWidth,viewportHeight);};draw();
        status.textContent='此浏览器未能创建 WebGL 场景，请启用硬件加速或使用支持 WebGL 的浏览器。';
        status.classList.add('error');return;
    }

    const camera={yaw:110*Math.PI/180,pitch:24*Math.PI/180,distance:3.6};
    const state={matrix:null,eye:null,pickable:[],left:0,width:1,height:1,drag:null,frame:0,
        lastTick:0,textureReady:false,contextLost:false};
    const byId=id=>document.getElementById(id);
    const checked=id=>byId(id).checked;
    const colour=(hex,alpha=1)=>[...hex.replace('#','').match(/../g).map(v=>parseInt(v,16)/255),alpha];
    const mix=(a,b,t)=>a.map((v,i)=>v+(b[i]-v)*t);
    // 地面站使用 WGS84；改变星座中的归一化半径时，地球网格也必须同步缩放，
    // 否则非默认半径会把地面站埋入球体。默认赤道半径仍为 1。
    const earthAxes=()=>{const a=6378.137/(projectScenario?.constellation.earth_radius_km??6378.137);return [a,a,a*(1-1/298.257223563)];};

    function shader(type,source){
        const result=gl.createShader(type);gl.shaderSource(result,source);gl.compileShader(result);
        if(!gl.getShaderParameter(result,gl.COMPILE_STATUS))throw new Error(gl.getShaderInfoLog(result));
        return result;
    }
    function program(vertex,fragment){
        const result=gl.createProgram();gl.attachShader(result,shader(gl.VERTEX_SHADER,vertex));
        gl.attachShader(result,shader(gl.FRAGMENT_SHADER,fragment));gl.linkProgram(result);
        if(!gl.getProgramParameter(result,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(result));
        return result;
    }
    const sphereProgram=program(`
        attribute vec3 position;attribute vec2 uv;uniform mat4 matrix;
        varying vec2 texUV;varying vec3 normal;
        void main(){gl_Position=matrix*vec4(position,1.0);texUV=uv;normal=normalize(position);}
    `,`
        precision mediump float;uniform sampler2D earthTexture;uniform float ready;
        varying vec2 texUV;varying vec3 normal;
        void main(){vec3 colour=mix(vec3(0.04,0.17,0.29),texture2D(earthTexture,texUV).rgb,ready);
        float light=0.62+0.38*max(0.0,dot(normalize(normal),normalize(vec3(1.0,0.3,0.8))));
        gl_FragColor=vec4(colour*light,1.0);}
    `);
    // 链路用面向屏幕的窄三角形绘制，避免 Windows WebGL 只支持 1px gl.LINES。
    // 三角形仍使用三维端点的真实深度，因此能被地球正确遮挡，不是屏幕上的假弧线。
    const lineProgram=program(`
        attribute vec3 startPoint;attribute vec3 endPoint;attribute vec2 corner;
        attribute vec4 colour;attribute float thickness;
        uniform mat4 matrix;uniform vec2 resolution;varying vec4 lineColour;
        void main(){vec4 a=matrix*vec4(startPoint,1.0),b=matrix*vec4(endPoint,1.0);
        vec2 direction=(b.xy/b.w-a.xy/a.w)*resolution;
        vec2 normal=vec2(-direction.y,direction.x)/max(length(direction),0.001);
        vec4 p=mix(a,b,corner.x);p.xy+=normal*corner.y*thickness/resolution*p.w;
        gl_Position=p;lineColour=colour;}
    `,`
        precision mediump float;varying vec4 lineColour;void main(){gl_FragColor=lineColour;}
    `);
    const pointProgram=program(`
        attribute vec3 position;attribute vec4 colour;attribute float size;
        uniform mat4 matrix;uniform float pixelRatio;varying vec4 pointColour;
        void main(){gl_Position=matrix*vec4(position,1.0);gl_PointSize=size*pixelRatio;pointColour=colour;}
    `,`
        precision mediump float;varying vec4 pointColour;
        void main(){float d=length(gl_PointCoord-vec2(0.5));if(d>0.5)discard;
        gl_FragColor=vec4(pointColour.rgb,pointColour.a*(1.0-smoothstep(0.37,0.5,d)));}
    `);
    const sphereBuffer=gl.createBuffer(),sphereIndices=gl.createBuffer();
    const lineBuffer=gl.createBuffer(),pointBuffer=gl.createBuffer();
    let sphereCount=0,sphereRadius=null;
    function createSphere(){
        const data=[],indices=[],columns=128,rows=64;
        for(let row=0;row<=rows;row++)for(let col=0;col<=columns;col++){
            const lon=2*Math.PI*col/columns-Math.PI,lat=Math.PI*row/rows-Math.PI/2;
            data.push(Math.cos(lat)*Math.cos(lon)*earthAxes()[0],Math.cos(lat)*Math.sin(lon)*earthAxes()[1],Math.sin(lat)*earthAxes()[2],col/columns,row/rows);
        }
        for(let row=0;row<rows;row++)for(let col=0;col<columns;col++){
            const a=row*(columns+1)+col,b=a+columns+1;indices.push(a,b,a+1,b,b+1,a+1);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER,sphereBuffer);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(data),gl.STATIC_DRAW);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,sphereIndices);gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,new Uint16Array(indices),gl.STATIC_DRAW);
        sphereCount=indices.length;
        sphereRadius=projectScenario?.constellation.earth_radius_km??6378.137;
    }
    createSphere();
    const texture=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,texture);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([18,58,85,255]));
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    function uploadTexture(){
        if(!mapImage.complete||!mapImage.naturalWidth||state.contextLost)return;
        try{
            // 5400px 原图超过部分 GPU 的纹理上限；先缩至 2048px，兼容 WebGL 1。
            const surface=document.createElement('canvas');surface.width=Math.min(2048,gl.getParameter(gl.MAX_TEXTURE_SIZE));surface.height=surface.width/2;
            surface.getContext('2d').drawImage(mapImage,0,0,surface.width,surface.height);
            gl.bindTexture(gl.TEXTURE_2D,texture);gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,true);
            gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,surface);state.textureReady=true;
        }catch(error){status.textContent='地球纹理未加载，几何与路径仍可查看。';}
        draw();
    }
    mapImage.addEventListener('load',uploadTexture);

    function attribute(prog,name,count,stride,offset){
        const location=gl.getAttribLocation(prog,name);gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location,count,gl.FLOAT,false,stride*4,offset*4);
    }
    const maximumAttributes=gl.getParameter(gl.MAX_VERTEX_ATTRIBS);
    function useProgram(prog){
        // 属性数组是 WebGL 全局状态；切换程序时全部禁用，再启用本次真正使用的属性。
        // 防止上一帧的小型点缓冲区残留到下一帧的大型地球网格中，触发越界校验。
        for(let i=0;i<maximumAttributes;i++)gl.disableVertexAttribArray(i);
        gl.useProgram(prog);
    }
    function matrix(prog){gl.uniformMatrix4fv(gl.getUniformLocation(prog,'matrix'),false,new Float32Array(state.matrix));}
    function appendLine(data,a,b,c,width=1,dashed=false){
        if(dashed){for(let k=0;k<16;k+=2)appendLine(data,mix(a,b,k/16),mix(a,b,(k+1)/16),c,width);return;}
        for(const [t,side] of [[0,-1],[1,-1],[0,1],[0,1],[1,-1],[1,1]])data.push(...a,...b,t,side,...c,width);
    }
    function drawLines(data){
        if(!data.length)return;
        useProgram(lineProgram);matrix(lineProgram);
        gl.uniform2f(gl.getUniformLocation(lineProgram,'resolution'),state.width,state.height);
        gl.bindBuffer(gl.ARRAY_BUFFER,lineBuffer);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(data),gl.DYNAMIC_DRAW);
        for(const [name,count,offset] of [['startPoint',3,0],['endPoint',3,3],['corner',2,6],['colour',4,8],['thickness',1,12]])attribute(lineProgram,name,count,13,offset);
        gl.drawArrays(gl.TRIANGLES,0,data.length/13);
    }
    function drawPoints(data){
        if(!data.length)return;
        useProgram(pointProgram);matrix(pointProgram);gl.uniform1f(gl.getUniformLocation(pointProgram,'pixelRatio'),deviceScale);
        gl.bindBuffer(gl.ARRAY_BUFFER,pointBuffer);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array(data),gl.DYNAMIC_DRAW);
        attribute(pointProgram,'position',3,8,0);attribute(pointProgram,'colour',4,8,3);attribute(pointProgram,'size',1,8,7);
        gl.drawArrays(gl.POINTS,0,data.length/8);
    }
    function project(point){
        const p=M.project(point,state.matrix,state.width,state.height);if(p)p.x+=state.left;return p;
    }
    function visible(point){return checked('globeXray')||!M.occluded(point,state.eye,earthAxes());}
    function groundPoint(gs){
        const row=projectScenario?.stations.find(s=>s.station_name===gs.name);
        return row?M.ground(row,projectScenario.constellation.earth_radius_km):null;
    }
    function endpoint(name,positions){
        const station=groundStations.find(gs=>gs.name===name);
        if(station)return showGroundStations&&isGroundStationVisible(station)?groundPoint(station):null;
        const id=parseSatelliteId(name);return id===null?null:positions[id];
    }
    function updateViewport(){
        if(gpuCanvas.width!==canvas.width||gpuCanvas.height!==canvas.height){gpuCanvas.width=canvas.width;gpuCanvas.height=canvas.height;}
        state.left=byId('sidebar').classList.contains('collapsed')?0:byId('sidebar').getBoundingClientRect().width;
        state.width=Math.max(1,viewportWidth-state.left);state.height=viewportHeight;
        state.eye=[camera.distance*Math.cos(camera.pitch)*Math.cos(camera.yaw),camera.distance*Math.cos(camera.pitch)*Math.sin(camera.yaw),camera.distance*Math.sin(camera.pitch)];
        state.matrix=M.multiply(M.perspective(state.width/state.height),M.lookAt(state.eye));
        gl.viewport(Math.round(state.left*deviceScale),0,Math.round(state.width*deviceScale),Math.round(state.height*deviceScale));
    }
    function drawGlobe(){
        if(state.contextLost)return;
        updateViewport();state.pickable=[];
        if(sphereRadius!==(projectScenario?.constellation.earth_radius_km??6378.137))createSphere();
        gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
        gl.enable(gl.DEPTH_TEST);gl.depthFunc(gl.LEQUAL);gl.enable(gl.BLEND);gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
        useProgram(sphereProgram);matrix(sphereProgram);
        gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,texture);
        gl.uniform1i(gl.getUniformLocation(sphereProgram,'earthTexture'),0);gl.uniform1f(gl.getUniformLocation(sphereProgram,'ready'),state.textureReady?1:0);
        gl.bindBuffer(gl.ARRAY_BUFFER,sphereBuffer);attribute(sphereProgram,'position',3,5,0);attribute(sphereProgram,'uv',2,5,3);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,sphereIndices);gl.drawElements(gl.TRIANGLES,sphereCount,gl.UNSIGNED_SHORT,0);
        // 辅助轨道只显示几何轨迹，不表示轨道内已经分配了实际链路。
        const guides=[],routes=[],points=[],positions=[];
        const time=currentTime.getTime()/1000,c=projectScenario?.constellation;
        if(c){
            for(const sat of satellites)positions[sat.id]=M.satellite(c,projectScenario,time,sat.id);
            if(checked('globeOrbits'))for(let plane=0;plane<c.planes;plane++)for(let k=0;k<128;k++){
                appendLine(guides,M.satellite(c,projectScenario,time,plane*c.satellites_per_plane,2*Math.PI*k/128),
                    M.satellite(c,projectScenario,time,plane*c.satellites_per_plane,2*Math.PI*(k+1)/128),[.32,.56,.9,.24],.8);
            }
        }
        if(checked('globeGrid')){
            const surface=(lon,lat)=>[Math.cos(lat)*Math.cos(lon)*earthAxes()[0]*1.001,Math.cos(lat)*Math.sin(lon)*earthAxes()[1]*1.001,Math.sin(lat)*earthAxes()[2]*1.001];
            for(let lat=-60;lat<=60;lat+=30)for(let k=0;k<128;k++)appendLine(guides,surface(2*Math.PI*k/128,lat*Math.PI/180),surface(2*Math.PI*(k+1)/128,lat*Math.PI/180),[.6,.8,1,.16],.7);
            for(let lon=0;lon<360;lon+=30)for(let k=0;k<64;k++)appendLine(guides,surface(lon*Math.PI/180,-Math.PI/2+Math.PI*k/64),surface(lon*Math.PI/180,-Math.PI/2+Math.PI*(k+1)/64),[.6,.8,1,.16],.7);
        }
        gl.depthMask(false);drawLines(guides);gl.depthMask(true);
        if(checked('globeXray'))gl.disable(gl.DEPTH_TEST);
        const flows=displayedFlows().filter(f=>f.visible&&f.current&&!f.current.outage);
        const active=new Map(),endpointMarkers=[];
        for(const flow of flows){
            const route=flow.current,ids=route.ids,rgba=colour(flow.color),targetPath=projectPathField==='target_path';
            for(const id of ids)active.set(id,flow.color);
            for(let k=1;k<ids.length;k++)appendLine(routes,positions[ids[k-1]],positions[ids[k]],rgba,3,targetPath);
            const source=endpoint(route.source,positions),target=endpoint(route.target,positions);
            if(source&&ids.length){appendLine(routes,source,positions[ids[0]],rgba,2,true);endpointMarkers.push({point:source,colour:flow.color,role:'source'});}
            if(target&&ids.length){appendLine(routes,positions[ids[ids.length-1]],target,rgba,2,true);endpointMarkers.push({point:target,colour:flow.color,role:'target'});}
        }
        drawLines(routes);
        for(const sat of satellites){
            const p=positions[sat.id],highlight=active.has(sat.id);if(!p)continue;
            points.push(...p,...(highlight?colour(active.get(sat.id)):[.78,.87,1,1]),highlight?8:4);
            if(visible(p)){const screen=project(p);if(screen)state.pickable.push({...screen,type:'SAT',object:sat,point:p,highlight});}
        }
        if(showGroundStations){
            const seen=new Set();
            for(const gs of groundStations.filter(isGroundStationVisible)){
                if(seen.has(gs.name))continue;seen.add(gs.name);const p=groundPoint(gs);if(!p)continue;
                // 小幅抬升显示标记，避免与同一椭球表面的深度值发生闪烁；真实链路端点不抬升。
                const marker=p.map(v=>v*1.002);points.push(...marker,1,.65,.22,1,7);
                if(visible(marker)){const screen=project(marker);if(screen)state.pickable.push({...screen,type:'GS',object:gs,point:p,highlight:true});}
            }
        }
        drawPoints(points);gl.enable(gl.DEPTH_TEST);
        ctx.setTransform(deviceScale,0,0,deviceScale,0,0);ctx.clearRect(0,0,viewportWidth,viewportHeight);
        ctx.save();ctx.beginPath();ctx.rect(state.left,0,state.width,state.height);ctx.clip();
        if(checked('globeLabels'))for(const item of state.pickable){
            if(!item.highlight&&item.type!=='GS')continue;
            const text=item.type==='GS'?item.object.name:`SAT-${item.object.id}`;
            ctx.font='11px Segoe UI';ctx.strokeStyle='#071323';ctx.lineWidth=3;ctx.strokeText(text,item.x+8,item.y-8);ctx.fillStyle='#e2e8f0';ctx.fillText(text,item.x+8,item.y-8);
        }
        for(const marker of endpointMarkers){
            if(!visible(marker.point))continue;const p=project(marker.point);if(!p)continue;
            ctx.strokeStyle=marker.colour;ctx.lineWidth=2;ctx.beginPath();
            if(marker.role==='source'){ctx.moveTo(p.x,p.y-10);ctx.lineTo(p.x-8,p.y+6);ctx.lineTo(p.x+8,p.y+6);ctx.closePath();}
            else{ctx.moveTo(p.x,p.y-10);ctx.lineTo(p.x+8,p.y);ctx.lineTo(p.x,p.y+10);ctx.lineTo(p.x-8,p.y);ctx.closePath();}ctx.stroke();
        }
        const searched=state.pickable.find(p=>p.type==='SAT'&&p.object.id===searchedSatId);
        if(searched){ctx.beginPath();ctx.arc(searched.x,searched.y,14,0,Math.PI*2);ctx.strokeStyle='#fbbf24';ctx.lineWidth=2;ctx.stroke();}
        ctx.restore();
        byId('globeInfo').textContent=`${satellites.length} 星 · ${flows.length} 条${projectPathField==='target_path'?'目标':'服务'}路径 · 地固视图`;
        if(!status.classList.contains('error'))status.textContent=projectScenario?'拖动旋转地球 · 滚轮缩放 · 点击卫星定位':'请从左侧载入项目实验目录';
    }
    draw=drawGlobe;

    // 三维拾取只使用经深度/椭球遮挡检查后的节点，地球背面的节点不会被误选。
    hitTest=function(x,y){let result=null,distance=12;for(const item of state.pickable){const d=Math.hypot(item.x-x,item.y-y);if(d<distance){distance=d;result=item;}}return result;};
    function hover(event){
        const hit=hitTest(event.clientX,event.clientY);tooltip.style.display=hit?'block':'none';
        if(!hit)return;
        tooltip.style.left=`${Math.min(event.clientX+14,viewportWidth-270)}px`;tooltip.style.top=`${Math.min(event.clientY+14,viewportHeight-80)}px`;
        tooltip.textContent=hit.type==='SAT'?`SAT-${hit.object.id} · 轨道面 ${hit.object.plane} · 面内 ${hit.object.index}`:
            `${hit.object.name} · ${hit.object.latDeg.toFixed(2)}°, ${hit.object.lonDeg.toFixed(2)}°`;
    }
    function focus(point){
        camera.yaw=Math.atan2(point[1],point[0]);camera.pitch=Math.max(-1.45,Math.min(1.45,Math.atan2(point[2],Math.hypot(point[0],point[1]))));
        byId('globeRotate').checked=false;draw();
    }
    const search2d=doSearch;
    doSearch=function(){search2d();if(searchedSatId!==null&&projectScenario)focus(M.satellite(projectScenario.constellation,projectScenario,currentTime.getTime()/1000,searchedSatId));};
    const toggle2d=toggleSidebar;toggleSidebar=function(){toggle2d();draw();};
    // 捕获阶段拦截旧二维画布事件，保留侧栏按钮，避免一轮拖动同时触发二维平移。
    for(const name of ['mousedown','mousemove'])canvas.addEventListener(name,event=>event.stopImmediatePropagation(),{capture:true,passive:true});
    canvas.addEventListener('pointerdown',event=>{
        state.drag={x:event.clientX,y:event.clientY,startX:event.clientX,startY:event.clientY};
        canvas.setPointerCapture(event.pointerId);byId('globeRotate').checked=false;
    });
    canvas.addEventListener('pointermove',event=>{
        if(!state.drag){hover(event);return;}
        camera.yaw-=(event.clientX-state.drag.x)*.006;
        camera.pitch=Math.max(-1.5,Math.min(1.5,camera.pitch+(event.clientY-state.drag.y)*.006));
        state.drag.x=event.clientX;state.drag.y=event.clientY;tooltip.style.display='none';draw();
    });
    canvas.addEventListener('pointerup',event=>{
        if(state.drag&&Math.hypot(event.clientX-state.drag.startX,event.clientY-state.drag.startY)<4){
            const hit=hitTest(event.clientX,event.clientY);if(hit?.type==='SAT'){byId('inpSearch').value=hit.object.id;doSearch();}
        }
        state.drag=null;if(canvas.hasPointerCapture(event.pointerId))canvas.releasePointerCapture(event.pointerId);
    });
    canvas.addEventListener('pointercancel',()=>{state.drag=null;});
    // 捕获阶段执行缩放并阻止旧二维 wheel 监听；不能再注册一个更早的拦截器。
    canvas.addEventListener('wheel',event=>{
        event.stopImmediatePropagation();event.preventDefault();camera.distance=Math.max(1.45,Math.min(12,camera.distance*Math.exp(event.deltaY*.001)));draw();
    },{passive:false,capture:true});
    for(const id of ['globeOrbits','globeGrid','globeLabels','globeXray'])byId(id).addEventListener('change',draw);
    byId('globeReset').onclick=()=>{camera.yaw=110*Math.PI/180;camera.pitch=24*Math.PI/180;camera.distance=3.6;byId('globeRotate').checked=false;draw();};
    byId('globeFocus').onclick=()=>{
        const flow=displayedFlows().find(f=>f.visible&&f.current&&!f.current.outage);
        if(!flow?.current.ids.length)return;
        const c=projectScenario.constellation,points=flow.current.ids.map(id=>M.satellite(c,projectScenario,currentTime.getTime()/1000,id));
        const average=[0,1,2].map(i=>points.reduce((sum,p)=>sum+p[i],0)/points.length);focus(Math.hypot(...average)>.1?average:points[0]);
    };
    function tick(now){
        if(checked('globeRotate')&&!state.drag&&!document.hidden){camera.yaw+=Math.min(50,now-state.lastTick)*.0001;draw();}
        state.lastTick=now;state.frame=requestAnimationFrame(tick);
    }
    state.frame=requestAnimationFrame(tick);
    gpuCanvas.addEventListener('webglcontextlost',event=>{event.preventDefault();state.contextLost=true;status.classList.add('error');status.textContent='三维图形上下文已中断，请刷新页面恢复。';cancelAnimationFrame(state.frame);});
    // GPU 上下文中断后的旧缓冲区和程序均不可重用；提示刷新而不是静默展示错误画面。
    uploadTexture();draw();
})();
