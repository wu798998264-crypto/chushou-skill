"""Chronological original frames; candidate boundaries are not verified cuts."""
FRAME_REVIEW = ('以下图片是候选时间段内按时间排列的原帧，尚未确认是否属于同一镜头。用简短中文按先后记录：'
                '第一帧谁在何处，手和道具接触在哪里；中间谁移动、遮挡了谁；末帧人物视线、道具和手在哪里。'
                '先列相邻帧的可见变化，再判断连续运动或疑似剪辑；仅凭视角、景别、背景变化不能断言切镜。'
                '疑似切点注明两侧帧时间；缺少中间原帧或无法排除快速运动、遮挡时写无法确认。'
                '比较背景同一物体的位置和大小与前景人物的大小变化，再判断重新构图、人物运动或相机运动；'
                '单凭人物变大不能判定推镜。看不清的动作写无法确认。最后依次列可见字幕，机器读数需对照图片。')


BOUNDARY_REVIEW = ('按顺序读图；分段边界只是候选，不能预设发生切镜。用四项简短回答，保留时间和证据。'
                   '① 连续性：与前段末帧比有哪些可见变化？能否排除连续运动或遮挡？切镜不确定时明确说明。'
                   '② 动作：哪位人物对谁或什么物体做了什么，起点、终点各在哪里？'
                   '③ 运动：以固定背景和前后遮挡判断朝向。主体靠近、远离、横穿、原地或无法区分？摄影机有何依据？'
                   '④ 画面文字：按时序列出可读字幕。仅使用图上可见或多帧证实的内容。')


def sequence(frames):
    if len(frames) <= 4:
        return frames
    return [frames[round(i*(len(frames)-1)/3)] for i in range(4)]


def review_batches(frames):
    """Cover decoded motion frames in native-image groups, sharing a boundary.

    The four-frame sequence above is an overview. It must not discard the
    intervening action evidence when a reader follows the detailed plan.
    """
    if len(frames) < 2:
        return [frames] if frames else []
    return [frames[start:start+6] for start in range(0, len(frames)-1, 5)]
