# Windows only. Prepare artificial test inputs in advance. No speech engine runs in the app.
$ErrorActionPreference = 'Stop'
$fixtures = Join-Path $PSScriptRoot '../.artifacts/pineacam/fixtures'
New-Item -ItemType Directory -Force -Path $fixtures | Out-Null
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Speech
$entries=@(
    @('a','南瓜小米糊','2816','180 克'),
    @('b','紫薯燕麦糊','7534','260 克'),
    @('c','苹果山药糊','4927','120 克'),
    @('d','红枣玉米糊','8053','150 克')
)
function New-PackChart($entry, [int]$width, $variant) {
    $img = [System.Drawing.Bitmap]::new($width, $width * 3 / 4)
    $g=[System.Drawing.Graphics]::FromImage($img)
    $g.TextRenderingHint=[System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.ColorTranslator]::FromHtml('#D6D0C4'))
    $scale=$width/640
    $g.ScaleTransform($scale,$scale)
    if ($variant -eq "far") {$g.TranslateTransform(186,116);$g.ScaleTransform(0.47,0.47); $g.RotateTransform(8)}
    $brush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::Black)
    function Paint-Box([string]$color,$x,$y,$w,$h) {
        $brush.Color=[System.Drawing.ColorTranslator]::FromHtml($color)
        $g.FillRectangle($brush, [single]$x, [single]$y, [single]$w, [single]$h)
    }
    function Paint-Line([string]$label,[int]$size,$x,$y,$color) {
        $brush.Color=[System.Drawing.ColorTranslator]::FromHtml($color)
        $font=[System.Drawing.Font]::new('Microsoft YaHei', $size,[System.Drawing.FontStyle]::Bold,[System.Drawing.GraphicsUnit]::Pixel)
        $g.DrawString($label,$font,$brush,[single]$x,[single]$y)
        $font.Dispose()
    }
    Paint-Box '#AEA997' 146 39 368 419
    Paint-Box '#FFF9E7' 136 27 368 419
    Paint-Box '#366054' 136 27 368 24
    Paint-Box '#366054' 136 425 368 21
    Paint-Box '#FADE96' 136 137 368 94
    Paint-Line '田园谷物' 28 260 78 '#366054'
    if ($variant -ne 'masked') {
        Paint-Line $entry[1] 44 205 153 '#1A2D3A'
        Paint-Line ('编号  '+$entry[2]) 30 238 262 '#132631'
    } else {
        Paint-Box '#767570' 124 133 390 182
    }
    Paint-Line ('净含量  '+$entry[3]) 21 236 327 '#2D383B'
    Paint-Line '测试样张  /  虚构包装' 14 241 385 '#5A665D'
    $img.Save((Join-Path $fixtures ($entry[0]+'-'+$variant+'-'+$width+'.jpg')), [System.Drawing.Imaging.ImageFormat]::Jpeg)
    $brush.Dispose(); $g.Dispose(); $img.Dispose()
}
foreach ($entry in $entries) {
    foreach ($w in @(320,640,1280)) {
        New-PackChart $entry $w 'front'
        New-PackChart $entry $w 'far'
    }
    New-PackChart $entry 640 'masked'
}
function New-SpeechInput($name,$phrase,$voice,$rate=0) {
    $synth=[System.Speech.Synthesis.SpeechSynthesizer]::new()
    try{
        $synth.SelectVoice($voice)
        $synth.Rate = $rate
        $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono)
        $out=Join-Path $fixtures ($name+'.wav')
        $synth.SetOutputToWaveFile($out,$format)
        $synth.Speak($phrase)
        $synth.SetOutputToNull()
        Write-Output ($name + ' '+[math]::Round(((Get-Item -LiteralPath $out).Length-44)/32000,2)+'s')
    }finally{ $synth.Dispose() }
}
$testVoice='Microsoft Huihui Desktop'
New-SpeechInput 'ref' '窗外的阳光很温暖，今天我们一起读一段简单的文字。' 'Microsoft Kangkang'
New-SpeechInput 'ask' '请告诉我，画面上的商品全名和编号分别是什么？' $testVoice 1
New-SpeechInput 'ask2' '停，换成现在这包，只念新的四位编号。' $testVoice 1
New-SpeechInput 'ask_long' '请先读出这包食品的全名和编号，再用三句话描述包装的外观。' $testVoice 1

New-SpeechInput 'short' '请只回答四个字，测试成功。' $testVoice 1
New-SpeechInput 'scene' '请用一句话说，画面里正在处理什么食材，做什么动作？' $testVoice 1
New-SpeechInput 'change' '画面变了，请只说这一次往锅里放了什么。' $testVoice 1
New-SpeechInput 'action' '画面又变了。请告诉我现在看到的物品和动作。' $testVoice 1

New-SpeechInput 'describe' '请简短描述现在的画面。' $testVoice 2
New-SpeechInput 'now' '现在看到了什么？' $testVoice 2
New-SpeechInput 'watch' '眼前的东西是什么？' $testVoice 2
New-SpeechInput 'focus' '这次呢？说一下当前画面。' $testVoice 2
New-SpeechInput 'ask3' '再换一包，报出现在的编号。' $testVoice 1
New-SpeechInput 'wait' '停。' $testVoice 0
New-SpeechInput 'poem_far' '床前明月光，疑是地上霜。举头望明月，低头思故乡。这首诗通过对明月的描写，表达了诗人对家乡的思念。' 'Microsoft Kangkang'
New-SpeechInput 'switch_language' '稍等一下，请换成英文。' $testVoice 1
New-SpeechInput 'translate_poem' '等一下，请把刚才那首诗翻译成英语。' $testVoice 1
New-SpeechInput 'change_question' '等一下，请问三加五等于多少？只说数字。' $testVoice 1
New-SpeechInput 'pause_request' '先停一下。' $testVoice 1
New-SpeechInput 'backchannel' '嗯，嗯，好。' $testVoice 0
New-SpeechInput 'ack' '知道了，谢谢。' $testVoice 1
New-SpeechInput 'other_request' '请换成一个简单的例子。' 'Microsoft Kangkang' 1
