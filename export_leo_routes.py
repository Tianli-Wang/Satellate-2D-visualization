"""将真实实验日志打包到二维或三维 HTML，不依赖旧项目 CSV。

在主项目根目录可直接执行本文件，例如：
python external/Satellate-2D-visualization/export_leo_routes.py --run outputs/path_demo --view 3d
"""

import argparse
import base64
import json
import math
from pathlib import Path
import sys

try:
    from leo_routing.scenario.mega_constellation import make_mega_constellation
    from leo_routing.scenario.scenario import make_small_constellation
except ModuleNotFoundError as error:
    # 子仓库提供独立脚本入口，但几何校验仍复用主项目实现。未安装主项目时，
    # 只定位当前文件所处主项目的 src，不从用户当前目录或其他位置猜测模块。
    if error.name != 'leo_routing':
        raise
    project_src = Path(__file__).resolve().parents[2] / 'src'
    if not (project_src / 'leo_routing').is_dir():
        raise ModuleNotFoundError('请安装 leo_routing，或将本工具放在主项目的 external 子目录中') from error
    sys.path.insert(0, str(project_src))
    from leo_routing.scenario.mega_constellation import make_mega_constellation
    from leo_routing.scenario.scenario import make_small_constellation


def load_run(directory: Path) -> dict:
    """读取一种实验，兼容 simulate/evaluate 的 flows 和 compare 的 flows_after。

    所有坐标均在记录的步末时刻查询原几何提供器。经纬度只用于二维投影，
    不参与求路；可见边按几何提供器的采样保持规则计算，不能解释为 ACTIVE。
    """
    config = json.loads((directory / 'config.json').read_text(encoding='utf-8-sig'))
    scenario = config.get('scenario', {})
    kind = scenario.get('kind')
    if kind not in {'small_constellation', 'mega_constellation'} or not {'stations', 'pairs'} <= scenario.keys():
        raise ValueError(f'{directory}: 缺少可复原的星座场景配置')
    builder = make_mega_constellation if kind == 'mega_constellation' else make_small_constellation
    _, geometry, _, _ = builder(config.get('seed', 7), scenario)
    nodes = [{'id': node, 'name': geometry.node_names[node],
              'kind': 'ground' if node in geometry.stations else 'satellite'} for node in geometry.nodes]
    frames = []
    with (directory / 'steps.jsonl').open(encoding='utf-8-sig') as stream:
        for line_number, line in enumerate(stream, 1):
            if not line.strip():
                continue
            row = json.loads(line)
            time = row['time']
            if not isinstance(time, (int, float)) or not math.isfinite(time) or time < 0:
                raise ValueError(f'{directory}: 第 {line_number} 行时间无效')
            if frames and time <= frames[-1]['time']:
                raise ValueError(f'{directory}: 时间必须严格递增')
            flows = row.get('flows_after', row.get('flows'))
            if not isinstance(flows, list):
                raise ValueError(f'{directory}: 第 {line_number} 行缺少逐流路径，训练日志不支持回放')
            for flow in flows:
                if flow['source_node'] not in geometry.nodes or flow['destination_node'] not in geometry.nodes:
                    raise ValueError(f'{directory}: 业务端点不在场景中')
                for field in ('service_path', 'target_path'):
                    for edge in flow[field]:
                        if len(edge) != 4 or edge[0] not in geometry.nodes or edge[2] not in geometry.nodes:
                            raise ValueError(f'{directory}: 路径引用无效节点或终端对')
            positions = {}
            for node, (x, y, z) in geometry.positions(time).items():
                # 卫星使用地心纬度；城市直接采用输入的地理纬度，避免椭球转换误差。
                station = geometry.stations.get(node)
                positions[node] = ([station.longitude_deg, station.latitude_deg] if station else
                                   [math.degrees(math.atan2(y, x)), math.degrees(math.atan2(z, math.hypot(x, y)))])
            pairs = sorted({(edge.i, edge.j) for edge in geometry.visible_edges(time)})
            frames.append({'step': row['step'], 'time': time, 'cost': row.get('cost'),
                           'events': row.get('events', {}), 'flows': flows,
                           'positions': positions, 'visible_pairs': pairs})
    if not frames:
        raise ValueError(f'{directory}: 没有可回放的步记录')
    return {'label': f"{directory.name} · {config.get('policy', 'unknown')} · seed {config.get('seed', '?')}",
            'source': str(directory.resolve()), 'scenario': scenario, 'nodes': nodes, 'frames': frames}


def export_routes(inputs: list[Path], output: Path, dimension: str = '2d') -> int:
    """接受单次目录或 compare 根目录；去重后导出二维或三维回放。

    模板、绘制脚本和地图均来自本子仓库，数据内嵌后直接双击即可使用。
    默认二维保持既有调用兼容；三维在共享适配器之后依次加载数学与绘制脚本。
    转义小于号以防城市名称等输入提前关闭 script 标签，且拒绝覆盖已有文件。
    """
    if dimension not in {'2d', '3d'}:
        raise ValueError('展示维度必须为 2d 或 3d')
    if not inputs:
        raise ValueError('至少提供一个实验目录')
    directories = []
    for path in inputs:
        path = Path(path)
        if not path.is_dir():
            raise ValueError(f'实验目录不存在：{path}')
        matches = [path] if (path / 'steps.jsonl').is_file() else sorted(p.parent for p in path.glob('*/seed_*/steps.jsonl'))
        if not matches:
            raise ValueError(f'目录中找不到 steps.jsonl：{path}')
        for directory in matches:
            if directory.resolve() not in directories:
                directories.append(directory.resolve())
    runs = [load_run(directory) for directory in directories]
    payload = json.dumps(runs, ensure_ascii=False, allow_nan=False, separators=(',', ':')).replace('<', '\\u003c')
    template_name = 'leoRouting3DWebUI.html' if dimension == '3d' else 'leoRoutingWebUI.html'
    template = Path(__file__).with_name(template_name).read_text(encoding='utf-8')
    # 按 HTML 中既有顺序内嵌脚本，不改变适配器读取数据和三维初始化的先后关系。
    script_names = ['leo_routing_adapter.js']
    if dimension == '3d':
        script_names.extend(['leo_routing_3d_math.js', 'leo_routing_3d.js'])
    for script_name in script_names:
        script = Path(__file__).with_name(script_name).read_text(encoding='utf-8')
        marker = f'<script src="{script_name}"></script>'
        if marker not in template:
            raise ValueError(f'{template_name} 缺少脚本引用：{script_name}')
        template = template.replace(marker, '<script>' + script + '</script>')
    # 二维仍引用相对底图；三维模板已内嵌纹理以支持 file:// 下的 WebGL。
    # 保留相同替换规则，使两种导出都不依赖旁边的 map.jpg 文件。
    image = base64.b64encode(Path(__file__).with_name('map.jpg').read_bytes()).decode('ascii')
    template = template.replace('"./map.jpg"', '"data:image/jpeg;base64,' + image + '"')
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open('x', encoding='utf-8') as stream:
        stream.write(template.replace('/*__RUN_DATA__*/[]', payload))
    return len(runs)


def main(argv: list[str] | None = None) -> None:
    """子仓库自己的导出命令；不需要在主项目 src 下建立可视化包。"""
    parser = argparse.ArgumentParser(description='将 LEO 实验日志导出为离线二维/三维路径页面')
    parser.add_argument('--run', type=Path, nargs='+', required=True,
                        help='simulate/evaluate 目录或 compare 根目录，可传多个')
    parser.add_argument('--view', choices=('2d', '3d'), default='2d', help='显示维度，默认 2d')
    parser.add_argument('--output', type=Path, help='新的 HTML 文件；默认写入首个输入目录')
    args = parser.parse_args(argv)
    output = args.output or args.run[0] / ('routes_3d.html' if args.view == '3d' else 'routes.html')
    try:
        count = export_routes(args.run, output, dimension=args.view)
    except (ValueError, TypeError, KeyError, OSError) as error:
        # 输入格式或文件问题给出简短命令错误；内部实现异常仍保留 traceback 便于调试。
        parser.exit(2, f'导出失败：{error}\n')
    print(json.dumps({'output': str(output.resolve()), 'view': args.view, 'runs': count}, ensure_ascii=False))


if __name__ == '__main__':
    main()
