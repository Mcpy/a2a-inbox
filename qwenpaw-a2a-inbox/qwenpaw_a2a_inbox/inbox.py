# -*- coding: utf-8 -*-
"""a2a-inbox v1 语义层：会话寻址的消息盒子。

对应 ``PROTOCOL-v3-inbox.md`` §2 / §4 / §5 / §7。

四态，由「有没有被回复」和「有没有被放弃」决定，不由「读过」决定::

    pending ──claim──> consuming ──reply ok─
