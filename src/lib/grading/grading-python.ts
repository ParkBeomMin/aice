// 채점 전용 Pyodide 에 한 번 정의하는 Python 헬퍼 (T-06).
// 채점 프로필은 데이터(JSON)일 뿐이며, 여기 정의된 probe, 비교 연산(allowlist)만 실행한다. 프로필 안의 문자열을 Python 코드로 실행하지 않는다.
export const GRADING_PY = String.raw`
import sys, io, json, math, re, random, traceback, warnings, contextlib
import os, logging
logging.getLogger('matplotlib.font_manager').setLevel(logging.ERROR)  # (엔진 1.11.0) plt.rc 로 없는 한글 폰트를 지정해도 경고 숨김
# (엔진 1.5.0) 채점 Worker 에는 window 가 없으므로 matplotlib 은 항상 Agg (plt.show() 가 오류 없이 지나가도록, 연습 런타임과 동일)
os.environ.setdefault("MPLBACKEND", "Agg")
from pyodide.code import eval_code_async, find_imports

_g_ns = {"__name__": "__main__"}
_g_last = {"result": None, "stdout": "", "figures": [], "changed": []}
_g_pre = {}
_NAME_RE = re.compile(r"^[A-Za-z_\uac00-\ud7a3][A-Za-z0-9_\uac00-\ud7a3]{0,63}$")  # (엔진 1.11.0) 답안03 같은 한글 변수명 허용
MAX_STDOUT = 20000

class _ProbeError(Exception):
    pass

def _g_imports(code):
    try:
        return list(find_imports(code))
    except Exception:
        return []

def _g_seed():
    # 채점 재현성: 전역 난수 고정 (random_state 를 지정하지 않은 코드도 매번 같은 결과)
    random.seed(0)
    try:
        import numpy as np
        np.random.seed(0)
    except Exception:
        pass
    if "_acf_keras" in sys.modules:
        sys.modules["_acf_keras"].set_random_seed(0)
    return "ok"

def _var(name):
    if not isinstance(name, str) or not _NAME_RE.match(name):
        raise _ProbeError("허용되지 않는 변수 이름")
    if name not in _g_ns:
        raise _ProbeError(f"변수 {name} 가 없습니다")
    return _g_ns[name]

def _is_df(v):
    return type(v).__name__ == "DataFrame" and (type(v).__module__ or "").startswith("pandas")

def _is_series(v):
    return type(v).__name__ == "Series" and (type(v).__module__ or "").startswith("pandas")

def _df(name):
    v = _var(name)
    if not _is_df(v):
        raise _ProbeError(f"{name} 가 DataFrame 이 아닙니다 ({type(v).__name__})")
    return v

def _col(name, column):
    df = _df(name)
    if not isinstance(column, str) or column not in df.columns:
        raise _ProbeError(f"{name} 에 {column} 컬럼이 없습니다")
    return df[column]

def _num(x):
    try:
        f = float(x)
    except Exception:
        return None
    return None if math.isnan(f) else f

def _norm(v):
    """JSON 으로 옮길 수 있는 값으로 정규화"""
    if v is None or isinstance(v, (bool, str)):
        return v
    if isinstance(v, int):
        return v
    if isinstance(v, float):
        return None if math.isnan(v) else v
    t = type(v).__name__
    mod = type(v).__module__ or ""
    if mod.startswith("numpy"):
        if hasattr(v, "tolist"):
            return _norm(v.tolist())
    if _is_series(v):
        return {"__series__": {"index": [str(i) for i in v.index], "values": [_norm(x) for x in v.tolist()]}}
    if _is_df(v):
        return {"__dataframe__": {"shape": [int(v.shape[0]), int(v.shape[1])], "columns": [str(c) for c in v.columns]}}
    if isinstance(v, (list, tuple)):
        return [_norm(x) for x in v]
    if isinstance(v, dict):
        return {str(k): _norm(x) for k, x in v.items()}
    n = _num(v)
    if n is not None:
        return n
    return repr(v)[:200]

def _output_text():
    t = _g_last["stdout"]
    r = _g_last["result"]
    if r is not None:
        try:
            t += "\n" + str(r)
        except Exception:
            pass
    return t

# (엔진 1.1.0) 채점기가 학생 상태에서 기대 결과를 독립 계산하는 evaluator — 클래스, 하이퍼파라미터는 allowlist
_MODEL_CLASSES = {"LogisticRegression": ("sklearn.linear_model", "LogisticRegression"),
                  "RandomForestClassifier": ("sklearn.ensemble", "RandomForestClassifier"),
                  # (엔진 1.3.0) 회귀
                  "LinearRegression": ("sklearn.linear_model", "LinearRegression"),
                  "Ridge": ("sklearn.linear_model", "Ridge"),
                  "RandomForestRegressor": ("sklearn.ensemble", "RandomForestRegressor"),
                  "DecisionTreeRegressor": ("sklearn.tree", "DecisionTreeRegressor"),
                  "DecisionTreeClassifier": ("sklearn.tree", "DecisionTreeClassifier")}
_PARAM_KEYS = {"max_iter", "random_state", "n_estimators", "n_jobs", "C", "max_depth", "alpha", "min_samples_leaf", "min_samples_split"}
_PARAM_LIMITS = {"n_estimators": (1, 300), "max_depth": (1, 50), "n_jobs": (1, 1), "max_iter": (1, 10000), "min_samples_leaf": (1, 200), "min_samples_split": (2, 200)}

def _model_cls(name):
    import importlib
    if name not in _MODEL_CLASSES:
        raise _ProbeError("허용되지 않는 모델 클래스")
    m, c = _MODEL_CLASSES[name]
    return getattr(importlib.import_module(m), c)

def _params(d):
    d = d or {}
    if not isinstance(d, dict) or not set(d) <= _PARAM_KEYS or not all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in d.values()):
        raise _ProbeError("허용되지 않는 하이퍼파라미터")
    for k, (lo, hi) in _PARAM_LIMITS.items():
        if k in d and not (lo <= d[k] <= hi):
            raise _ProbeError("하이퍼파라미터 범위 초과")
    return dict(d)

def _predict(model, X, threshold=None):
    if threshold is None:
        return model.predict(X)
    t = float(threshold)
    if not 0.0 < t < 1.0:
        raise _ProbeError("임계값 범위 오류")
    import numpy as np
    return (np.asarray(model.predict_proba(X))[:, 1] >= t).astype(int)

_STATS = {"mean", "median", "sum", "min", "max", "std", "nunique", "count"}
_METRICS = {"accuracy", "f1", "precision", "recall", "r2", "mae", "mse", "rmse"}
_LOWER_IS_BETTER = {"mae", "mse", "rmse"}

def _metric_value(m, y, pred):
    if m not in _METRICS:
        raise _ProbeError("허용되지 않는 지표")
    from sklearn import metrics as M
    import math
    if m == "rmse":
        return math.sqrt(float(M.mean_squared_error(y, pred)))
    fn = {"accuracy": M.accuracy_score, "f1": M.f1_score, "precision": M.precision_score, "recall": M.recall_score,
          "r2": M.r2_score, "mae": M.mean_absolute_error, "mse": M.mean_squared_error}[m]
    return float(fn(y, pred))

_CLS_METRICS = {"precision", "recall", "f1", "accuracy"}

def _cls_metric(m, y, pred):
    """(엔진 1.4.0) 이진 분류 지표, 양성 1, zero_division=0"""
    from sklearn import metrics as M
    if m == "accuracy":
        return float(M.accuracy_score(y, pred))
    fn = {"precision": M.precision_score, "recall": M.recall_score, "f1": M.f1_score}[m]
    return float(fn(y, pred, pos_label=1, zero_division=0))

def _same_data(a, b):
    """(엔진 1.4.0) 학생 값 a 가 기대 DataFrame/Series b 와 인덱스, (DataFrame 이면) 컬럼 순서, 컬럼별 dtype 종류, 값이 같은지. 숫자 abs 1e-9, NaN==NaN"""
    if a is None or type(a).__name__ != type(b).__name__:
        return False
    if [str(i) for i in a.index] != [str(i) for i in b.index]:
        return False
    if _is_df(b):
        if [str(c) for c in a.columns] != [str(c) for c in b.columns]:
            return False
        pairs = [(a[c], b[c]) for c in b.columns]
    else:
        pairs = [(a, b)]
    for sa, sb in pairs:
        if sa.dtype.kind != sb.dtype.kind:
            return False
        for x, z in zip(sa.tolist(), sb.tolist()):
            fx, fz = _num(x), _num(z)
            if isinstance(x, float) or isinstance(z, float):
                if fx is None and fz is None:
                    continue
                if fx is None or fz is None or abs(fx - fz) > 1e-9:
                    return False
            elif x != z:
                return False
    return True

def _out_transform(v, t):
    """(엔진 1.9.0) 예측 후처리: identity 또는 expm1 만"""
    if t in (None, "identity"):
        return v
    if t != "expm1":
        raise _ProbeError("허용되지 않는 output_transform")
    import numpy as np
    arr = np.asarray(v, dtype=float)
    if arr.size > 200000 or not np.all(np.isfinite(arr)) or np.any(arr > 700):
        raise _ProbeError("expm1 을 적용할 수 없는 예측")
    return np.expm1(arr)

def _select_candidate(p):
    """(엔진 1.3.0) 후보 모델들의 지표를 학생 상태로 다시 계산해 최선 후보 (오차 지표는 작을수록, 나머지는 클수록). 동률이면 tie"""
    m = p.get("metric", "f1")
    if m not in _METRICS:
        raise _ProbeError("허용되지 않는 지표")
    y = _var(p["y"])
    scores = []
    for cnd in (p.get("candidates") or [])[:5]:
        mdl, X = _var(cnd["model"]), _var(cnd["X"])
        scores.append((cnd["name"], _metric_value(m, y, mdl.predict(X)), mdl, X))
    if not scores:
        raise _ProbeError("후보 없음")
    lower = (p.get("goal") == "min") if p.get("goal") in ("min", "max") else (m in _LOWER_IS_BETTER)
    best = (min if lower else max)(s for _, s, _, _ in scores)
    winners = [c for c in scores if abs(c[1] - best) <= 1e-12]
    tie = p.get("tie")
    return next((c for c in winners if c[0] == tie), winners[0])

def _probe(p):
    k = p.get("kind")
    if k == "var_type":
        name = p.get("var")
        if not isinstance(name, str) or not _NAME_RE.match(name):
            raise _ProbeError("허용되지 않는 변수 이름")
        if name not in _g_ns:
            return "missing"
        v = _g_ns[name]
        if _is_df(v): return "DataFrame"
        if _is_series(v): return "Series"
        if isinstance(v, bool): return "bool"
        if isinstance(v, int): return "int"
        if isinstance(v, float): return "float"
        if type(v).__module__.startswith("numpy") and type(v).__name__ == "ndarray": return "ndarray"
        if hasattr(v, "fit") and (hasattr(v, "predict") or hasattr(v, "transform")): return "estimator"
        return type(v).__name__
    if k == "df_shape":
        v = _var(p["var"])
        if not hasattr(v, "shape"):
            raise _ProbeError(f"{p['var']} 에 shape 가 없습니다")
        return [int(x) for x in v.shape]
    if k == "length":
        v = _var(p["var"])
        try:
            return int(len(v))
        except Exception:
            raise _ProbeError(f"{p['var']} 의 길이를 알 수 없습니다")
    if k == "columns":
        return [str(c) for c in _df(p["var"]).columns]
    if k == "null_count":
        if p.get("column") is not None:
            return int(_col(p["var"], p["column"]).isna().sum())
        return int(_df(p["var"]).isna().sum().sum())
    if k == "column_stat":
        stat = p.get("stat")
        if stat not in _STATS:
            raise _ProbeError("허용되지 않는 통계")
        s = _col(p["var"], p["column"])
        return _norm(getattr(s, stat)())
    if k == "non_numeric_columns":
        df = _df(p["var"])
        excl = set(p.get("exclude_columns") or [])
        out = []
        for c in df.columns:
            if str(c) in excl:
                continue
            kind = df[c].dtype.kind
            if kind not in "biuf":
                out.append(str(c))
        return out
    if k == "cell_result":
        return _norm(_g_last["result"])
    if k == "output_numbers":
        # print 출력 + 마지막 표현식 값 (출력 방식이 달라도 같은 결과면 인정)
        return [float(x) for x in re.findall(r"[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?", _output_text())][:500]
    if k == "output_text":
        return _output_text()[:5000]
    if k == "frames":
        # 이 셀이 만든 DataFrame 후보 (마지막 표현식 값 + 이 셀에서 새로 대입된 변수)
        col = p.get("column")
        cands = []
        res = _g_last["result"]
        if _is_df(res):
            cands.append(res)
        for n in _g_last["changed"]:
            v = _g_ns.get(n)
            if _is_df(v) and all(v is not c for c in cands):
                cands.append(v)
        out = []
        for f in cands[:10]:
            d = {"rows": int(f.shape[0]), "columns": sorted(str(c) for c in f.columns)}
            if col is not None:
                d["values"] = [_norm(x) for x in f[col].tolist()] if col in f.columns else None
            out.append(d)
        return out
    if k == "value":
        return _norm(_var(p["var"]))
    if k == "is_fitted":
        v = _var(p["var"])
        try:
            from sklearn.utils.validation import check_is_fitted
            check_is_fitted(v)
            return True
        except Exception:
            return False
    if k == "class_name":
        return type(_var(p["var"])).__name__
    if k == "attr_number":
        # 학습된 객체의 숫자 속성 (예: StandardScaler.n_samples_seen_). 이름은 allowlist
        attr = p.get("attr")
        if attr not in ("n_samples_seen_", "n_features_in_", "n_estimators", "max_iter"):
            raise _ProbeError("허용되지 않는 속성")
        v = getattr(_var(p["var"]), attr, None)
        if v is None:
            raise _ProbeError(f"{p['var']}.{attr} 가 없습니다")
        return _norm(v)
    if k == "metric" and p.get("metric") == "roc_auc":
        # (엔진 1.9.0) ROC-AUC 는 반드시 predict_proba(X)[:, 1] (양성 확률) 로 계산. threshold 금지
        import numpy as np
        from sklearn.metrics import roc_auc_score
        if p.get("threshold") is not None:
            raise _ProbeError("roc_auc 에는 threshold 를 쓸 수 없습니다")
        model, X, y = _var(p["model"]), _var(p["X"]), _var(p["y"])
        yv = np.asarray(y)
        if yv.ndim != 1 or set(np.unique(yv).tolist()) != {0, 1}:
            raise _ProbeError("양쪽 클래스(0, 1)가 모두 있는 이진 레이블만 지원합니다")
        classes = list(getattr(model, "classes_", []))
        if 1 not in classes:
            raise _ProbeError("모델에 양성(1) 클래스가 없습니다")
        prob = np.asarray(model.predict_proba(X))[:, classes.index(1)]
        if prob.shape != yv.shape or not np.all(np.isfinite(prob)):
            raise _ProbeError("확률 길이 또는 값 오류")
        return float(roc_auc_score(yv, prob))
    if k == "metric":
        m = p.get("metric")
        if m not in _METRICS:
            raise _ProbeError("허용되지 않는 지표")
        model, X, y = _var(p["model"]), _var(p["X"]), _var(p["y"])
        return _metric_value(m, y, _predict(model, X, p.get("threshold")))
    if k == "predictions":
        out = _predict(_var(p["model"]), _var(p["X"]), p.get("threshold"))
        return _norm(_out_transform(out, p.get("output_transform")))
    if k == "probabilities":
        import numpy as np
        return _norm(np.asarray(_var(p["model"]).predict_proba(_var(p["X"])))[:, 1])
    if k == "refit_predictions":
        # 지정 클래스, 하이퍼파라미터로 학생의 학습 데이터에서 새 모델을 학습해 평가 데이터 예측 (학생 객체는 변경하지 않음)
        cls = _model_cls(p.get("model_class"))
        Xtr, ytr, Xev = _var(p["X_train"]), _var(p["y_train"]), _var(p["X_eval"])
        tt = p.get("target_transform", "identity")
        if tt not in ("identity", "log1p"):
            raise _ProbeError("허용되지 않는 target_transform")
        if tt == "log1p":
            import numpy as np
            yv = np.asarray(ytr, dtype=float)
            if not np.all(np.isfinite(yv)) or np.any(yv <= -1):
                raise _ProbeError("log1p 를 적용할 수 없는 타깃")
            ytr = np.log1p(yv)
        model = cls(**_params(p.get("params"))).fit(Xtr.copy() if hasattr(Xtr, "copy") else Xtr, ytr)
        return _norm(_out_transform(_predict(model, Xev, p.get("threshold")), p.get("output_transform")))
    if k == "feature_importance_top":
        # (엔진 1.10.0) 학생이 학습한 트리 모델(model)의 feature_importances_ 를 특징 이름과 묶어 큰 값부터 top_n 개.
        # 이름은 model.feature_names_in_ (DataFrame 으로 학습), 없으면 transformer.get_feature_names_out(), 그다음 X 변수의 컬럼. 동률은 원래 컬럼 순서를 유지(안정 정렬).
        # field=index 면 이름 목록(순서 검사용), 아니면 이름별 값 Series
        import numpy as np
        mdl = _var(p["model"])
        imp = getattr(mdl, "feature_importances_", None)
        if imp is None:
            raise _ProbeError(f"{p['model']} 에 feature_importances_ 가 없습니다. 학습된 트리 모델이어야 합니다")
        imp = np.asarray(imp, dtype=float).ravel()
        names = getattr(mdl, "feature_names_in_", None)
        if names is None and p.get("transformer"):
            tr = _var(p["transformer"])
            if not hasattr(tr, "get_feature_names_out"):
                raise _ProbeError(f"{p['transformer']} 에 get_feature_names_out 이 없습니다")
            names = [str(x) for x in tr.get_feature_names_out()]
        if names is None and p.get("X"):
            names = list(_df(p["X"]).columns)
        if names is None or len(names) != len(imp):
            raise _ProbeError("특징 이름을 알 수 없습니다. DataFrame 으로 학습했는지 확인하세요")
        n = int(p.get("top_n", 5))
        if not 1 <= n <= 30:
            raise _ProbeError("top_n 범위 오류")
        order = sorted(range(len(imp)), key=lambda i: -imp[i])[:n]
        if p.get("field") == "index":
            return [str(names[i]) for i in order]
        if p.get("field") == "values":
            return [_norm(float(imp[i])) for i in order]
        return {"__series__": {"index": [str(names[i]) for i in order], "values": [_norm(float(imp[i])) for i in order]}}
    if k == "model_params":
        keys = p.get("keys") or []
        if not set(keys) <= _PARAM_KEYS:
            raise _ProbeError("허용되지 않는 파라미터 이름")
        gp = _var(p["var"]).get_params()
        return {key: _norm(gp.get(key)) for key in keys}
    if k == "best_model":
        # 후보 모델 지표를 학생 상태로 다시 계산해 최선 이름 (1.1.0: f1, accuracy / 1.3.0: 회귀 오차는 최소)
        return _select_candidate(p)[0]
    if k == "selected_predictions":
        # (엔진 1.3.0) best_model 과 같은 규칙으로 고른 후보의 예측
        _, _, mdl, X = _select_candidate(p)
        return _norm(mdl.predict(X))
    if k == "group_metric":
        # (엔진 1.3.0) 그룹별 지표: 예측(model, X 또는 candidates 선택)과 y 를 y 의 인덱스로 frame[column] 그룹에 맞춰 계산
        if p.get("candidates"):
            _, _, mdl, X = _select_candidate({**p, "metric": p.get("select_metric", "rmse")})
        else:
            mdl, X = _var(p["model"]), _var(p["X"])
        import pandas as pd
        y = _var(p["y"])
        if not _is_series(y):
            raise _ProbeError(f"{p['y']} 가 Series 가 아닙니다")
        pred = pd.Series(list(mdl.predict(X)), index=y.index)
        groups = _df(p["frame"]).loc[y.index, p["column"]]
        out = {}
        for g in sorted(set(map(str, groups))):
            mask = (groups.astype(str) == g).to_numpy()
            out[g] = _metric_value(p.get("metric", "mae"), y[mask], pred[mask])
        red = p.get("reduce")
        if red in ("argmax", "argmin"):
            target = (max if red == "argmax" else min)(out.values())
            return next(g for g, v in out.items() if abs(v - target) <= 1e-12)
        # 학생의 groupby 결과(Series)와 같은 형식으로 비교 (인덱스 = 그룹 이름 오름차순)
        return {"__series__": {"index": list(out.keys()), "values": list(out.values())}}
    if k == "figure_data_match":
        # (엔진 1.6.0) Figure 첫 축의 실제 데이터가 학생 현재 source 와 같은지. histogram: numpy.histogram(결측 제외, bins) 의 구간 경계와 빈도를 막대 x, width, height 와 비교.
        # scatter: 축의 모든 점 (x, y) 쌍을 source 의 같은 행 (x_column, y_column) 쌍과 순서 무관(multiset) 비교. 최대 20000 점, 숫자 abs 1e-6 + rel 1e-9
        import numpy as np
        f = _var(p["var"])
        if type(f).__name__ != "Figure" or not (type(f).__module__ or "").startswith("matplotlib") or len(f.axes) != 1:
            return False
        ax = f.axes[0]
        df = _df(p["source"])
        def _closearr(a, b):
            a = np.asarray(a, dtype=float); b = np.asarray(b, dtype=float)
            return a.shape == b.shape and bool(np.all(np.isfinite(a))) and bool(np.allclose(a, b, rtol=1e-9, atol=1e-6))
        if p.get("plot") == "histogram":
            col = p.get("column"); bins = p.get("bins")
            if col not in df.columns or not isinstance(bins, int) or isinstance(bins, bool) or not 1 <= bins <= 40:
                raise _ProbeError("히스토그램 설정 오류")
            vals = df[col].dropna().to_numpy(dtype=float)
            if len(vals) == 0 or len(vals) > 200000:
                raise _ProbeError("데이터 크기 오류")
            counts, edges = np.histogram(vals, bins=bins)
            rects = sorted([q for q in ax.patches if type(q).__name__ == "Rectangle"], key=lambda q: q.get_x())
            if len(rects) != bins:
                return False
            xs = [q.get_x() for q in rects]; ws = [q.get_width() for q in rects]; hs = [q.get_height() for q in rects]
            return _closearr(xs, edges[:-1]) and _closearr(np.add(xs, ws), edges[1:]) and _closearr(hs, counts)
        if p.get("plot") == "scatter":
            xc, yc = p.get("x_column"), p.get("y_column")
            if xc not in df.columns or yc not in df.columns:
                raise _ProbeError("산점도 컬럼이 없습니다")
            pts = [np.asarray(c.get_offsets(), dtype=float) for c in ax.collections if hasattr(c, "get_offsets") and len(c.get_offsets())]
            if not pts:
                return False
            got = np.concatenate(pts)
            if got.ndim != 2 or got.shape[1] != 2 or len(got) > 20000:
                return False
            exp = df[[xc, yc]].dropna().to_numpy(dtype=float)
            if len(got) != len(exp):
                return False
            got = got[np.lexsort((got[:, 1], got[:, 0]))]; exp = exp[np.lexsort((exp[:, 1], exp[:, 0]))]
            return _closearr(got, exp)
        if p.get("plot") == "bar":
            # (엔진 1.7.0) 막대 높이(x 위치 순)가 학생 series 값(순서대로)과 같은지, 막대 수 일치. check_labels 면 눈금 글자도 str(index) 와 비교
            sv = _var(p["series"])
            if not _is_series(sv) or len(sv) == 0 or len(sv) > 200:
                raise _ProbeError("series 오류")
            rects = sorted([q for q in ax.patches if type(q).__name__ == "Rectangle"], key=lambda q: q.get_x())
            vals = sv.to_numpy(dtype=float)
            ok = np.isfinite(vals)
            if len(rects) != int(ok.sum()):
                return False
            if not _closearr([q.get_height() for q in rects], vals[ok]):
                return False
            if p.get("check_labels") is True:
                f.canvas.draw()
                labs = [t.get_text() for t in ax.get_xticklabels()]
                want = [str(i) for i, k in zip(sv.index, ok) if k]
                if labs != want:
                    return False
            return True
        raise _ProbeError("plot 은 histogram, scatter, bar")
    if k == "scaled_with":
        # (엔진 1.6.0) var[scale_columns] 가 학생 scaler 로 source[scale_columns] 를 transform 한 값과 같고, 나머지 컬럼은 source 와 같은지 (인덱스, 컬럼 순서 포함)
        import numpy as np
        import pandas as pd
        got, src = _df(p["var"]), _df(p["source"])
        sc = _var(p["scaler"])
        cols = list(p.get("scale_columns") or [])
        if not cols or any(c not in src.columns for c in cols) or not hasattr(sc, "transform"):
            raise _ProbeError("표준화 설정 오류")
        exp = src.copy()
        try:
            exp[cols] = sc.transform(src[cols])
        except Exception:
            return False
        return _same_data(got, exp.astype({c: got[c].dtype for c in cols if c in got.columns}) if set(cols) <= set(got.columns) else exp)
    if k == "prediction_metric_selection":
        # (엔진 1.9.0) 학생 예측 배열(prediction_var) 들의 지표를 y 로 계산. 오차 지표는 최소, r2 는 최대, 동률 이름순. 모델 재학습 없음
        import numpy as np
        m = p.get("metric")
        if m not in ("mae", "mse", "rmse", "r2"):
            raise _ProbeError("허용되지 않는 지표")
        cands = p.get("candidates") or []
        names = [c.get("name") for c in cands]
        if not 1 <= len(cands) <= 5 or len(set(names)) != len(names) or any(not c.get("prediction_var") for c in cands):
            raise _ProbeError("후보 구성 오류")
        y = _var(p["y"]); yv = np.asarray(y, dtype=float)
        scores = {}
        for c in cands:
            pv = _var(c["prediction_var"])
            if _is_series(pv) and _is_series(y) and list(map(str, pv.index)) != list(map(str, y.index)):
                raise _ProbeError(f"{c['prediction_var']} 와 {p['y']} 의 인덱스가 다릅니다")
            arr = np.asarray(pv, dtype=float)
            if arr.shape != yv.shape or not np.all(np.isfinite(arr)):
                raise _ProbeError(f"{c['prediction_var']} 길이 또는 값 오류")
            scores[c["name"]] = _metric_value(m, yv, arr)
        if p.get("output") == "scores":
            return scores
        if p.get("output") != "selected":
            raise _ProbeError("output 은 selected 또는 scores")
        sign = -1.0 if m == "r2" else 1.0
        return sorted(names, key=lambda n: (round(sign * scores[n], 12), n))[0]
    if k == "preprocess_reproduced":
        # (엔진 1.8.0) 학생 현재 train_raw, test_raw 에서 순서대로 abs_diffs (|col - value|), impute (train_raw 통계로 양쪽 결측 대체),
        # ratios (num / (den + den_add)), onehot (get_dummies dtype=int, 평가는 훈련 컬럼에 맞춰 reindex fill 0) 를 다시 계산해
        # outputs train, test 변수의 인덱스, 컬럼 집합, 컬럼별 dtype 종류와 값 비교 → {train: bool, test: bool}
        import pandas as pd
        tr, te = _df(p["train_raw"]), _df(p["test_raw"])
        if len(tr) + len(te) > 200000:
            raise _ProbeError("데이터 크기 초과")
        def build(x):
            x = x.copy()
            for a in (p.get("abs_diffs") or [])[:3]:
                if a["column"] not in x.columns:
                    raise _ProbeError("컬럼이 없습니다")
                x[a["name"]] = (x[a["column"]] - float(a["value"])).abs()
            return x
        tr2, te2 = build(tr), build(te)
        imp = p.get("impute")
        if imp:
            cols = list(imp.get("columns") or [])
            if imp.get("stat") not in ("median", "mean") or any(c2 not in tr2.columns for c2 in cols):
                raise _ProbeError("결측 대체 설정 오류")
            stats = getattr(tr2[cols], imp["stat"])()
            tr2 = tr2.fillna(stats); te2 = te2.fillna(stats)
        for r in (p.get("ratios") or [])[:3]:
            add = float(r.get("den_add", 0))
            for x in (tr2, te2):
                if r["num"] not in x.columns or r["den"] not in x.columns:
                    raise _ProbeError("컬럼이 없습니다")
                x[r["name"]] = x[r["num"]] / (x[r["den"]] + add)
        oh = list(p.get("onehot_columns") or [])
        if oh:
            if any(c2 not in tr2.columns for c2 in oh):
                raise _ProbeError("인코딩할 컬럼이 없습니다")
            tr2 = pd.get_dummies(tr2, columns=oh, dtype=int)
            te2 = pd.get_dummies(te2, columns=oh, dtype=int).reindex(columns=tr2.columns, fill_value=0)
        res = {}
        for key, exp in (("train", tr2), ("test", te2)):
            vn = (p.get("outputs") or {}).get(key)
            if not vn:
                continue
            got = _g_ns.get(vn) if isinstance(vn, str) and _NAME_RE.match(vn) else None
            if got is None or not _is_df(got) or set(map(str, got.columns)) != set(map(str, exp.columns)):
                res[key] = False; continue
            res[key] = _same_data(got[list(exp.columns)], exp)
        return res
    if k == "scaler_fitted_on":
        # (엔진 1.8.0) StandardScaler 의 n_features_in_, n_samples_seen_, mean_, var_ 가 source[columns] (실수) 로 fit 한 값과 같은지
        import numpy as np
        sc = _var(p["var"])
        if type(sc).__name__ != "StandardScaler" or not hasattr(sc, "mean_"):
            raise _ProbeError(f"{p['var']} 가 fit 된 StandardScaler 가 아닙니다")
        src = _df(p["source"])
        cols = list(p.get("scale_columns") or [])
        if not cols or any(c2 not in src.columns for c2 in cols):
            raise _ProbeError("컬럼이 없습니다")
        a = src[cols].to_numpy(dtype=float)
        nss = sc.n_samples_seen_
        nss = int(nss if np.ndim(nss) == 0 else np.max(nss))
        if int(sc.n_features_in_) != len(cols) or nss != len(a):
            return False
        return bool(np.allclose(sc.mean_, np.nanmean(a, axis=0), rtol=1e-9, atol=1e-9) and np.allclose(sc.var_, np.nanvar(a, axis=0), rtol=1e-9, atol=1e-9))
    if k == "cost_selection":
        # (엔진 1.7.0) 이진 분류 후보별 비용 fp*FP + fn*FN (labels [0, 1]) 을 학생 상태로 재계산. output scores 면 {이름: 비용}, selected 면 최소 비용 (동률 이름 오름차순)
        import numpy as np
        from sklearn.metrics import confusion_matrix as _cm
        cands = p.get("candidates") or []
        names = [c.get("name") for c in cands]
        if not 1 <= len(cands) <= 5 or len(set(names)) != len(names):
            raise _ProbeError("후보 구성 오류")
        costs = p.get("costs") or {}
        cfp, cfn = costs.get("fp"), costs.get("fn")
        if not all(isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= 100 for v in (cfp, cfn)):
            raise _ProbeError("비용은 0~100 정수")
        y = _var(p["y"]); yv = np.asarray(y)
        if yv.ndim != 1 or not set(np.unique(yv).tolist()) <= {0, 1}:
            raise _ProbeError("이진(0/1) 레이블만 지원합니다")
        scores, thr = {}, {}
        for c in cands:
            X = _var(c["X"])
            if hasattr(X, "index") and hasattr(y, "index") and list(map(str, X.index)) != list(map(str, y.index)):
                raise _ProbeError(f"{c['X']} 와 {p['y']} 의 인덱스가 다릅니다")
            t = c.get("threshold")
            if c.get("threshold_var"):
                # (엔진 1.9.0) 학생 변수의 임계값 (0~1 사이 숫자 스칼라)
                tv = _num(_var(c["threshold_var"]))
                if tv is None or not (0.0 < tv < 1.0):
                    raise _ProbeError(f"{c['threshold_var']} 가 0~1 사이 숫자가 아닙니다")
                t = tv
            pred = np.asarray(_predict(_var(c["model"]), X, t))
            if pred.shape != yv.shape:
                raise _ProbeError("예측 길이가 레이블과 다릅니다")
            tn, fp, fn, tp = _cm(yv, pred, labels=[0, 1]).ravel()
            scores[c["name"]] = int(cfp * fp + cfn * fn)
            thr[c["name"]] = 0.5 if t is None else float(t)
        out = p.get("output")
        if out == "scores":
            return scores
        if out == "cost":
            if len(cands) != 1:
                raise _ProbeError("output cost 는 후보 1개만")
            return scores[names[0]]
        tb = p.get("tie_break", "name_asc")
        if tb not in ("name_asc", "lower_threshold", "higher_threshold"):
            raise _ProbeError("tie_break 오류")
        key = {"name_asc": lambda n: (scores[n], n), "lower_threshold": lambda n: (scores[n], thr[n], n), "higher_threshold": lambda n: (scores[n], -thr[n], n)}[tb]
        best = sorted(names, key=key)[0]
        if out == "selected":
            return best
        if out == "selected_threshold":
            return thr[best]
        raise _ProbeError("output 은 selected, selected_threshold, scores, cost")
    if k == "time_split_reproduced":
        # (엔진 1.7.0) 학생 현재 frame 에서 date_column < cutoff 를 훈련, 나머지를 평가로 다시 나눠 outputs 와 비교 (output match).
        # output train_period / test_period 는 학생 outputs X_train / X_test 인덱스의 frame 날짜 (최소, 최대) 를 YYYY-MM-DD 로 반환
        import pandas as pd
        df = _df(p["frame"])
        dc, tgt = p.get("date_column"), p.get("target")
        drop = list(p.get("drop") or [])
        if dc not in df.columns or tgt not in drop or dc not in drop or any(c not in df.columns for c in drop):
            raise _ProbeError("분할 기준 컬럼이 없습니다")
        if df[dc].dtype.kind != "M":
            raise _ProbeError(f"{dc} 가 날짜(datetime) 형식이 아닙니다")
        try:
            cut = pd.Timestamp(str(p.get("cutoff")))
        except Exception:
            raise _ProbeError("cutoff 형식 오류")
        outs = p.get("outputs") or {}
        mode = p.get("output", "match")
        if mode in ("train_period", "test_period"):
            vn = outs.get("X_train" if mode == "train_period" else "X_test")
            part = _var(vn)
            if not hasattr(part, "index") or len(part) == 0 or not set(part.index) <= set(df.index):
                raise _ProbeError("분할 결과의 인덱스를 원본에서 찾을 수 없습니다")
            dts = df.loc[part.index, dc]
            return [dts.min().strftime("%Y-%m-%d"), dts.max().strftime("%Y-%m-%d")]
        if mode != "match":
            raise _ProbeError("output 오류")
        m = df[dc] < cut
        X = df.drop(columns=drop); y = df[tgt]
        exp = {"X_train": X[m], "X_test": X[~m], "y_train": y[m], "y_test": y[~m]}
        return {k2: _same_data(_g_ns.get(vn) if isinstance(vn, str) and _NAME_RE.match(vn) else None, exp[k2]) for k2, vn in outs.items() if k2 in exp}
    if k == "subset_metric":
        # (엔진 1.7.0) 모델 예측을 y 인덱스에 맞추고 frame.loc[y.index, column] >= value 인 행만의 지표
        import numpy as np
        import pandas as pd
        y = _var(p["y"])
        if not _is_series(y):
            raise _ProbeError(f"{p['y']} 가 Series 가 아닙니다")
        X = _var(p["X"])
        if hasattr(X, "index") and list(map(str, X.index)) != list(map(str, y.index)):
            raise _ProbeError(f"{p['X']} 와 {p['y']} 의 인덱스가 다릅니다")
        pred = pd.Series(np.asarray(_predict(_var(p["model"]), X, p.get("threshold"))), index=y.index)
        w = p.get("where") or {}
        fr = _df(p["frame"])
        if w.get("op") != "ge" or w.get("column") not in fr.columns or not set(y.index) <= set(fr.index):
            raise _ProbeError("조건 오류")
        mask = (fr.loc[y.index, w["column"]] >= float(w["value"])).to_numpy()
        if not mask.any():
            raise _ProbeError("조건에 맞는 행이 없습니다")
        return _metric_value(p.get("metric", "mae"), y[mask], pred[mask])
    if k == "transformer_check":
        # (엔진 1.7.0) ColumnTransformer 구조 (순서대로 단계 클래스, 컬럼, OneHotEncoder 옵션. 이름은 비교하지 않음) 와 source 로 fit 했는지 (imputer 중앙값, scaler 평균, 학습 행 수)
        import numpy as np
        ct = _var(p["var"])
        if type(ct).__name__ != "ColumnTransformer" or not hasattr(ct, "transformers_"):
            raise _ProbeError(f"{p['var']} 가 fit 된 ColumnTransformer 가 아닙니다")
        allowed = {"Pipeline", "SimpleImputer", "StandardScaler", "OneHotEncoder"}
        src = _df(p["source"])
        struct, fit_ok = [], True
        for name, tr, cols in ct.transformers_:
            if name == "remainder":
                if len(cols):
                    struct.append(["remainder", str(tr), [str(c) for c in cols], {}])
                continue
            steps = [s2 for _, s2 in tr.steps] if type(tr).__name__ == "Pipeline" else [tr]
            cls = [type(s2).__name__ for s2 in steps]
            if not set(cls) <= allowed:
                raise _ProbeError("허용되지 않는 변환기")
            info = {}
            for s2 in steps:
                if type(s2).__name__ == "OneHotEncoder":
                    info = {"handle_unknown": s2.handle_unknown, "sparse_output": bool(s2.sparse_output)}
            struct.append([cls, [str(c) for c in cols], info])  # 이름은 풀이마다 달라도 됨 (make_column_transformer 등)
            part = src[list(cols)]
            for s2 in steps:
                t = type(s2).__name__
                if t == "SimpleImputer":
                    if getattr(s2, "strategy", None) == "median":
                        fit_ok &= bool(np.allclose(s2.statistics_, part.median().to_numpy(dtype=float), atol=1e-9, equal_nan=True))
                    part = part.fillna(dict(zip(part.columns, s2.statistics_)))
                elif t == "StandardScaler":
                    fit_ok &= int(s2.n_samples_seen_ if np.ndim(s2.n_samples_seen_) == 0 else np.max(s2.n_samples_seen_)) == len(src)
                    fit_ok &= bool(np.allclose(s2.mean_, part.to_numpy(dtype=float).mean(axis=0), atol=1e-6))
        return {"structure": struct, "fit_on_source": bool(fit_ok)}
    if k == "transformed_with":
        # (엔진 1.7.0) var 가 학생 transformer.transform(source) 결과와 모양, 값이 같은지 (학생 객체는 바꾸지 않음)
        import numpy as np
        tr = _var(p["transformer"])
        if type(tr).__name__ not in ("ColumnTransformer", "Pipeline", "StandardScaler", "OneHotEncoder", "SimpleImputer"):
            raise _ProbeError("허용되지 않는 변환기")
        try:
            exp = np.asarray(tr.transform(_df(p["source"])), dtype=float)
            got = np.asarray(_var(p["var"]), dtype=float)
        except Exception:
            return False
        return got.shape == exp.shape and bool(np.allclose(got, exp, rtol=1e-9, atol=1e-9))
    if k == "stratified_cv_scores":
        # (엔진 1.7.0) Pipeline([clone(transformer), LogisticRegression(params)]) 를 StratifiedKFold 로 교차 검증한 fold 별 f1 (폴드마다 전처리 재학습)
        import numpy as np
        from sklearn.base import clone
        from sklearn.pipeline import Pipeline
        from sklearn.model_selection import StratifiedKFold, cross_val_score
        if p.get("model_class") != "LogisticRegression" or p.get("scoring", "f1") != "f1":
            raise _ProbeError("교차 검증은 LogisticRegression, f1 만")
        tr = _var(p["transformer"])
        if type(tr).__name__ not in ("ColumnTransformer", "Pipeline"):
            raise _ProbeError("허용되지 않는 변환기")
        X, y = _df(p["X"]), _var(p["y"])
        ns_ = p.get("n_splits", 5)
        if len(X) > 5000 or not isinstance(ns_, int) or not 2 <= ns_ <= 5 or len(X) != len(y):
            raise _ProbeError("교차 검증 범위 초과")
        rs = p.get("random_state")
        cv = StratifiedKFold(n_splits=ns_, shuffle=bool(p.get("shuffle")), random_state=(rs if p.get("shuffle") else None))
        pipe = Pipeline([("preprocessor", clone(tr)), ("model", _model_cls("LogisticRegression")(**_params(p.get("params"))))])
        return [float(v) for v in cross_val_score(pipe, X, y, cv=cv, scoring="f1", n_jobs=1)]
    if k == "onehot_reproduced":
        # (엔진 1.5.0) 학생의 현재 source (assign 으로 Series 컬럼 추가 가능) 에 pd.get_dummies(columns=onehot_columns, dtype=int) 를 다시 적용한 결과와 var 비교 (컬럼 집합, 인덱스, 컬럼별 dtype 종류와 값)
        import pandas as pd
        src = _df(p["source"])
        cols = list(p.get("onehot_columns") or [])
        extra = p.get("assign") or {}
        if len(extra) > 3:
            raise _ProbeError("assign 은 3개까지")
        if extra:
            src = src.copy()
            for name, vn in extra.items():
                if not _NAME_RE.match(str(name)):
                    raise _ProbeError("허용되지 않는 컬럼 이름")
                sv = _var(vn)
                if not _is_series(sv) or [str(i) for i in sv.index] != [str(i) for i in src.index]:
                    raise _ProbeError(f"{vn} 가 같은 인덱스의 Series 가 아닙니다")
                src[name] = sv
        # (엔진 1.9.0 수정) assign 으로 추가한 컬럼도 인코딩 대상이 될 수 있으므로 추가 후 확인
        if not cols or any(c not in src.columns for c in cols):
            raise _ProbeError("인코딩할 컬럼이 없습니다")
        exp = pd.get_dummies(src, columns=cols, dtype=int)
        got = _var(p["var"])
        if not _is_df(got) or set(map(str, got.columns)) != set(map(str, exp.columns)):
            return False
        return _same_data(got[list(exp.columns)], exp)
    if k == "confusion_matrix":
        # (엔진 1.5.0) 이진 혼동행렬 [[TN, FP], [FN, TP]] (labels 순서), 예측은 pred 변수 또는 model+X(+threshold) 로 학생 상태에서 계산
        import numpy as np
        from sklearn.metrics import confusion_matrix as _cm
        yv = np.asarray(_var(p["y"]))
        if p.get("pred"):
            pv = np.asarray(_var(p["pred"]))
        else:
            pv = np.asarray(_predict(_var(p["model"]), _var(p["X"]), p.get("threshold")))
        if yv.shape != pv.shape or yv.ndim != 1:
            raise _ProbeError("예측 길이가 레이블과 다릅니다")
        labels = p.get("labels") or [0, 1]
        if sorted(labels) != [0, 1]:
            raise _ProbeError("labels 는 0, 1")
        cmx = _cm(yv, pv, labels=labels)
        cell = p.get("cell")
        if cell is not None:
            # (엔진 1.7.0) labels [0, 1] 기준 한 칸: tn, fp, fn, tp
            if cell not in ("tn", "fp", "fn", "tp") or labels != [0, 1]:
                raise _ProbeError("cell 은 tn, fp, fn, tp (labels [0, 1])")
            return int(cmx.ravel()[["tn", "fp", "fn", "tp"].index(cell)])
        return cmx.tolist()
    if k == "metric_gap":
        # (엔진 1.5.0) 같은 모델의 두 데이터 지표 차이 metric(X_a, y_a) - metric(X_b, y_b) (예: 훈련 R2 - 평가 R2)
        m = p.get("metric")
        if m not in _METRICS:
            raise _ProbeError("허용되지 않는 지표")
        model = _var(p["model"])
        a = _metric_value(m, _var(p["y_a"]), _predict(model, _var(p["X_a"])))
        b = _metric_value(m, _var(p["y_b"]), _predict(model, _var(p["X_b"])))
        return a - b
    if k == "column_values":
        # (엔진 1.4.0) DataFrame 컬럼 값 (minus_column 이 있으면 column - minus_column). as_list 면 위치 순서 리스트, 아니면 인덱스 포함 Series 형식
        df = _df(p["var"])
        c, mc = p.get("column"), p.get("minus_column")
        if c not in df.columns or (mc is not None and mc not in df.columns):
            raise _ProbeError("컬럼이 없습니다")
        s = df[c] - df[mc] if mc is not None else df[c]
        return [_norm(x) for x in s.tolist()] if p.get("as_list") is True else _norm(s)
    if k == "figure_info":
        # (엔진 1.4.0) 학생이 변수에 저장한 matplotlib Figure 의 구조 정보 하나 (axes 수, 첫 축의 xlabel, ylabel, 막대 수, 산점도 점 수)
        f = _var(p["var"])
        if type(f).__name__ != "Figure" or not (type(f).__module__ or "").startswith("matplotlib"):
            raise _ProbeError(f"{p['var']} 가 matplotlib Figure 가 아닙니다")
        field = p.get("field")
        axes = list(f.axes)
        if field == "axes":
            return len(axes)
        if not axes:
            raise _ProbeError("그림에 축이 없습니다")
        ax = axes[0]
        if field == "xlabel":
            return str(ax.get_xlabel())
        if field == "ylabel":
            return str(ax.get_ylabel())
        if field == "bars":
            return sum(1 for q in ax.patches if type(q).__name__ == "Rectangle")
        if field == "points":
            return int(sum(len(c.get_offsets()) for c in ax.collections if hasattr(c, "get_offsets")))
        if field == "bar_total":
            return float(sum(q.get_height() for q in ax.patches if type(q).__name__ == "Rectangle"))
        if field in ("x_mean", "y_mean"):
            import numpy as np
            offs = [np.asarray(c.get_offsets()) for c in ax.collections if hasattr(c, "get_offsets") and len(c.get_offsets())]
            if not offs:
                raise _ProbeError("산점도 점이 없습니다")
            allp = np.concatenate(offs)
            return float(np.nanmean(allp[:, 0 if field == "x_mean" else 1]))
        raise _ProbeError("허용되지 않는 field")
    if k == "split_reproduced":
        # (엔진 1.4.0) 학생의 현재 frame 에서 drop 컬럼을 뺀 X 와 target 을 지정 설정으로 다시 나눠 학생 분할 변수와 인덱스, 컬럼 순서, dtype 종류, 값 비교
        df = _df(p["frame"])
        tgt = p.get("target")
        drop = list(p.get("drop") or [])
        if tgt not in drop or not all(isinstance(c, str) for c in drop) or any(c not in df.columns for c in drop):
            raise _ProbeError("분할 기준 컬럼이 없습니다")
        ts, rs = p.get("test_size"), p.get("random_state")
        if not isinstance(ts, (int, float)) or isinstance(ts, bool) or not (0.0 < float(ts) < 1.0):
            raise _ProbeError("test_size 범위 오류")
        if not isinstance(rs, int) or isinstance(rs, bool) or not (0 <= rs <= 2147483647):
            raise _ProbeError("random_state 범위 오류")
        from sklearn.model_selection import train_test_split
        X = df.drop(columns=drop)
        y = df[tgt]
        parts = train_test_split(X, y, test_size=float(ts), random_state=rs, stratify=(y if p.get("stratify") is True else None))
        outs = p.get("outputs") or {}
        res = {}
        for key, exp in zip(("X_train", "X_test", "y_train", "y_test"), parts):
            vn = outs.get(key)
            if not vn:
                continue
            res[key] = _same_data(_g_ns.get(vn) if isinstance(vn, str) and _NAME_RE.match(vn) else None, exp)
        return res
    if k == "constrained_selection":
        # (엔진 1.4.0) 이진 분류 후보를 학생 상태로 다시 예측해 제약(constraint) 통과 후보 중 objective 최적, 없으면 fallback 최적, 동률은 이름 오름차순
        import math
        import numpy as np
        cands = p.get("candidates") or []
        names = [c.get("name") for c in cands]
        if not 1 <= len(cands) <= 5 or len(set(names)) != len(names):
            raise _ProbeError("후보 구성 오류")
        cons, obj, fb = p.get("constraint") or {}, p.get("objective") or {}, p.get("fallback") or {}
        for part in (cons, obj, fb):
            if part.get("metric") not in _CLS_METRICS:
                raise _ProbeError("허용되지 않는 지표")
        cv = cons.get("value")
        if cons.get("op") != "ge" or not isinstance(cv, (int, float)) or isinstance(cv, bool) or not (0.0 <= float(cv) <= 1.0):
            raise _ProbeError("제약 조건 오류")
        if obj.get("goal") not in ("max", "min") or fb.get("goal") not in ("max", "min") or p.get("tie", "name_asc") != "name_asc":
            raise _ProbeError("선택 규칙 오류")
        y = _var(p["y"])
        yv = np.asarray(y)
        if yv.ndim != 1 or not set(np.unique(yv).tolist()) <= {0, 1}:
            raise _ProbeError("이진(0/1) 레이블만 지원합니다")
        need = list(dict.fromkeys([cons["metric"], obj["metric"], fb["metric"]]))
        scores = {}
        for c in cands:
            X = _var(c["X"])
            if hasattr(X, "index") and hasattr(y, "index") and list(map(str, X.index)) != list(map(str, y.index)):
                raise _ProbeError(f"{c['X']} 와 {p['y']} 의 인덱스가 다릅니다")
            pred = np.asarray(_predict(_var(c["model"]), X, c.get("threshold")))
            if pred.shape != yv.shape:
                raise _ProbeError("예측 길이가 레이블과 다릅니다")
            sc = {m: _cls_metric(m, yv, pred) for m in need}
            if not all(math.isfinite(v) for v in sc.values()):
                raise _ProbeError("지표 계산 오류")
            scores[c["name"]] = sc
        if p.get("output") == "scores":
            return scores
        if p.get("output") != "selected":
            raise _ProbeError("output 은 selected 또는 scores")
        passed = [n for n in names if scores[n][cons["metric"]] >= float(cv) - 1e-12]
        pool, rule = (passed, obj) if passed else (names, fb)
        sign = -1.0 if rule["goal"] == "max" else 1.0
        return sorted(pool, key=lambda n: (round(sign * scores[n][rule["metric"]], 12), n))[0]
    if k == "imputed_against":
        # (엔진 1.3.0) var[column] 이 raw[column] 의 결측 위치에서 stat_var[column] 의 통계값, 나머지는 raw 와 같은지 (인덱스 기준)
        raw = _col(p["raw"], p["column"])
        cur = _col(p["var"], p["column"])
        st = p.get("stat", "median")
        if st not in ("median", "mean"):
            raise _ProbeError("허용되지 않는 통계")
        src = _col(p["stat_var"], p["column"])
        target = float(getattr(src, st)())
        if list(map(str, cur.index)) != list(map(str, raw.index)):
            return {"filled_dev": float("inf"), "kept_dev": float("inf"), "same_rows": False}
        miss = raw.isna().to_numpy()
        fd = kd = 0.0
        for a, b, mm in zip(cur.tolist(), raw.tolist(), miss):
            va = _num(a)
            if va is None:
                return {"filled_dev": float("inf"), "kept_dev": float("inf"), "same_rows": True}
            if mm:
                fd = max(fd, abs(va - target))
            else:
                kd = max(kd, abs(va - _num(b)))
        return {"filled_dev": fd, "kept_dev": kd, "same_rows": True}
    if k == "series_index":
        v = _var(p["var"])
        if not hasattr(v, "index"):
            raise _ProbeError(f"{p['var']} 에 index 가 없습니다")
        return [str(i) for i in v.index]
    if k == "imputation_from_source":
        # 실행 전 source(df_raw) 의 결측 위치, 관측 통계를 기록해 두고, var(df_clean) 에서 결측 위치는 통계값, 나머지는 원래 값인지
        key = ("src", p["source"], p["column"])
        pre = _g_pre.get(key)
        if pre is None:
            raise _ProbeError("실행 전 원본 상태를 기록하지 못했습니다")
        s = _col(p["var"], p["column"])
        target = pre["stat"]
        if list(map(str, s.index)) != pre["index"]:
            return {"filled_dev": float("inf"), "kept_dev": float("inf"), "same_rows": False}
        filled = [_num(s.iloc[i]) for i in pre["missing_pos"]]
        kept = [(_num(s.iloc[i]), pre["values"][i]) for i in range(len(pre["values"])) if i not in pre["missing_set"]]
        fd = float("inf") if any(v is None for v in filled) else (max((abs(v - target) for v in filled), default=0.0))
        kd = float("inf") if any(a is None for a, _ in kept) else (max((abs(a - b) for a, b in kept), default=0.0))
        return {"filled_dev": fd, "kept_dev": kd, "same_rows": True}
    if k == "frame_unchanged":
        # (엔진 1.2.0) 셀 실행 전 source 스냅샷과 var 비교: 행(인덱스), 컬럼 순서, dtype, 값 (except_columns 제외). 숫자 abs 1e-9, NaN==NaN
        snap = _g_pre.get(("frame", p["source"]))
        if snap is None:
            raise _ProbeError("실행 전 원본 상태를 기록하지 못했습니다")
        df = _df(p["var"])
        excl = set(p.get("except_columns") or [])
        want_cols = [c for c in snap["columns"]]
        got_cols = [str(c) for c in df.columns]
        out = {"same_rows": [str(i) for i in df.index] == snap["index"], "same_columns": got_cols == want_cols, "changed_columns": []}
        if not out["same_rows"]:
            return out
        for c in want_cols:
            if c in excl or c not in got_cols:
                continue
            col = df[c]
            sv = snap["values"][c]
            if col.dtype.kind != snap["kinds"][c]:
                out["changed_columns"].append(c); continue
            cur = col.tolist()
            for a, b in zip(cur, sv):
                fa, fb = _num(a), _num(b)
                if isinstance(b, float) or isinstance(a, float):
                    if fa is None and fb is None:
                        continue
                    if fa is None or fb is None or abs(fa - fb) > 1e-9:
                        out["changed_columns"].append(c); break
                elif a != b:
                    out["changed_columns"].append(c); break
        return out
    if k == "imputed_values":
        # 셀 실행 전 결측 위치에 채워진 값과 실행 전 통계(stat)의 최대 차이
        key = (p["var"], p["column"])
        pre = _g_pre.get(key)
        if pre is None:
            raise _ProbeError("실행 전 상태를 기록하지 못했습니다")
        stat = p.get("stat")
        if stat not in ("mean", "median"):
            raise _ProbeError("허용되지 않는 통계")
        s = _col(p["var"], p["column"])
        mask, target = pre["mask"], pre[stat]
        idx = [i for i in mask if i in s.index]
        if not idx:
            raise _ProbeError("결측이었던 행이 남아 있지 않습니다 (행 삭제 등)")
        vals = [_num(s.loc[i]) for i in idx]
        if any(v is None for v in vals):
            return float("inf")
        return max(abs(v - target) for v in vals)
    if k == "cell_figure":
        # (엔진 1.11.0) 이 셀이 만든 그림 (index 번째, 기본 0) 의 정보 하나. field=count 는 그림 수
        figs = _g_last["figures"]
        f = p.get("field")
        if f == "count":
            return len(figs)
        i = int(p.get("index", 0))
        if not 0 <= i < len(figs):
            raise _ProbeError("이 셀에서 그린 그래프가 없습니다. 그래프를 그리는 코드를 실행했는지 확인하세요")
        if f not in ("bars", "axes", "lines", "line_ydata", "title", "xlabel", "ylabel", "legend", "texts", "points", "suptitle",
                     "bar_table", "box_table", "heatmap_values", "heatmap_labels", "legend_line"):
            raise _ProbeError("허용되지 않는 field")
        if f == "legend_line":
            lab = p.get("label")
            if lab not in figs[i].get("legend_lines", {}):
                raise _ProbeError(f"범례가 '{lab}' 인 선이 없습니다")
            return figs[i]["legend_lines"][lab]
        if f in ("heatmap_values", "heatmap_labels"):
            hm = figs[i].get("heatmap")
            if not hm:
                raise _ProbeError("히트맵이 없습니다")
            return hm["values"] if f == "heatmap_values" else {"x": hm["x"], "y": hm["y"]}
        if f == "line_ydata" and p.get("line") is not None:
            ln = int(p["line"])
            if not 0 <= ln < len(figs[i]["line_ydata"]):
                raise _ProbeError(f"그래프에 선이 {len(figs[i]['line_ydata'])}개뿐입니다")
            return figs[i]["line_ydata"][ln]
        return figs[i][f]
    if k in ("keras_model", "keras_history", "keras_callback", "keras_predict", "keras_fit", "keras_checkpoint"):
        return _keras_probe(k, p)
    if k == "module_name":
        # (엔진 1.11.0) 별칭 변수가 가리키는 모듈 이름 (import pandas as pd → 'pandas')
        v = _g_ns.get(p["var"]) if _NAME_RE.match(str(p.get("var", ""))) else None
        return getattr(v, "__name__", None) if type(v).__name__ == "module" else None
    if k == "group_counts":
        # (엔진 1.11.0) source 를 x_column (그리고 y_column) 으로 나눈 행 수. {x 값 문자열: 개수들(정렬, 0 제외)}
        df = _df(p["source"])
        xc, hc = p.get("x_column"), p.get("y_column")
        if xc not in df.columns or (hc is not None and hc not in df.columns):
            raise _ProbeError("컬럼이 없습니다")
        out = {}
        if hc is None:
            for key, n in df[xc].value_counts(dropna=True).items():
                out[str(key)] = {"": float(n)}
        else:
            for (a, b), n in df.groupby([xc, hc], dropna=True).size().items():
                if int(n) > 0:
                    out.setdefault(str(a), {})[str(b)] = float(n)
        return out
    if k == "group_quantiles":
        # (엔진 1.11.0) source 를 x_column 으로 나눈 y_column 의 [Q1, 중앙값, Q3] (결측 제외, 선형 보간 = matplotlib boxplot 과 같음)
        df = _df(p["source"])
        xc, yc = p.get("x_column"), p.get("y_column")
        if xc not in df.columns or yc not in df.columns:
            raise _ProbeError("컬럼이 없습니다")
        out = {}
        for key, g in df[[xc, yc]].dropna().groupby(xc):
            q = g[yc].astype(float).quantile([0.25, 0.5, 0.75]).tolist()
            out[str(key)] = [round(float(x), 9) for x in q]
        return out
    if k == "corr_values":
        # (엔진 1.11.0) source 수치형 컬럼 상관계수 행렬. field=labels 면 컬럼 이름, 아니면 행 순서로 펼친 값
        df = _df(p["source"])
        cm = df.corr(numeric_only=True)
        if p.get("field") == "labels":
            return [str(c) for c in cm.columns]
        return [None if v != v else round(float(v), 9) for v in cm.to_numpy().reshape(-1)]
    if k == "heatmap_annot_match":
        # (엔진 1.11.0) 이 셀 히트맵의 칸별 주석 숫자가 source 상관계수와 같은지 (표시 자릿수만큼 반올림 허용). 모든 칸에 하나씩
        figs = _g_last["figures"]
        hm = figs[0].get("heatmap") if figs else None
        if not hm:
            return False
        cm = _df(p["source"]).corr(numeric_only=True)
        n = len(cm.columns)
        def _near(ticks, labs, v):
            if not ticks or len(ticks) != len(labs):
                return None
            i = min(range(len(ticks)), key=lambda j: abs(ticks[j] - v))
            return labs[i] if abs(ticks[i] - v) <= 0.5 else None
        seen = set()
        for x, y, txt in hm["annots"]:
            cx, ry = _near(hm["xt"], hm["x"], x), _near(hm["yt"], hm["y"], y)
            if cx not in cm.columns or ry not in cm.index or (ry, cx) in seen:
                return False
            seen.add((ry, cx))
            t = str(txt).strip().replace("−", "-")
            try:
                got = float(t)
            except ValueError:
                return False
            d = len(t.split(".")[1]) if "." in t else 0
            if abs(got - float(cm.loc[ry, cx])) > 0.5 * 10 ** (-d) + 1e-9:
                return False
        return len(seen) == n * n
    if k == "cell_hist_match":
        # (엔진 1.11.0) 이 셀 첫 그래프의 히스토그램 막대가 source[column] (결측 제외) 의 numpy.histogram(bins) 와 같은지 (구간 경계와 빈도)
        import numpy as np
        figs = _g_last["figures"]
        if not figs:
            return False
        col, bins = p.get("column"), p.get("bins")
        df = _df(p["source"])
        if col not in df.columns or not isinstance(bins, int) or isinstance(bins, bool) or not 1 <= bins <= 100:
            raise _ProbeError("히스토그램 설정 오류")
        counts, edges = np.histogram(df[col].dropna().to_numpy(dtype=float), bins=bins)
        rects = [x for x in figs[0].get("rects", []) if x[2] != 0 or True]
        if len(rects) != bins:
            return False
        xs = np.array([x[0] for x in rects]); ws = np.array([x[1] for x in rects]); hs = np.array([x[2] for x in rects])
        return bool(np.allclose(xs, edges[:-1], atol=1e-6, rtol=1e-9) and np.allclose(xs + ws, edges[1:], atol=1e-6, rtol=1e-9) and np.allclose(hs, counts, atol=1e-9))
    if k == "cell_scatter_match":
        # (엔진 1.11.0) 이 셀 첫 그래프의 산점도 점 (x, y) 쌍이 source 의 (x_column, y_column) 쌍(결측 행 제외)과 순서 무관 같은지
        import numpy as np
        figs = _g_last["figures"]
        sc = figs[0].get("scatter") if figs else None
        if not sc:
            return False
        df = _df(p["source"])
        xc, yc = p.get("x_column"), p.get("y_column")
        if xc not in df.columns or yc not in df.columns:
            raise _ProbeError("컬럼이 없습니다")
        got = np.asarray(sc, dtype=float); exp = df[[xc, yc]].dropna().to_numpy(dtype=float)
        if got.shape != exp.shape:
            return False
        got = got[np.lexsort((got[:, 1], got[:, 0]))]; exp = exp[np.lexsort((exp[:, 1], exp[:, 0]))]
        return bool(np.allclose(got, exp, atol=1e-6, rtol=1e-9))
    if k == "group_stat":
        # (엔진 1.11.0) source 를 x_column 으로 나눈 y_column 통계 (mean, median, sum). {x: {"": 값}} (bar_table 과 같은 모양, seaborn barplot 비교용)
        df = _df(p["source"])
        xc, yc, st = p.get("x_column"), p.get("y_column"), p.get("stat", "mean")
        if xc not in df.columns or yc not in df.columns or st not in ("mean", "median", "sum"):
            raise _ProbeError("설정 오류")
        g2 = getattr(df.groupby(xc)[yc], st)()
        return {str(key): {"": round(float(v), 9)} for key, v in g2.items()}
    if k == "first_value":
        # (엔진 1.11.0) var 의 첫 값을 digits 자리로 반올림 (digits 0 이면 정수). 회귀 예측 답 독립 검산용
        import numpy as np
        try:
            a = np.asarray(_var(p["var"]), dtype=float).reshape(-1)
        except (TypeError, ValueError):
            raise _ProbeError(f"{p['var']} 가 숫자 배열이 아닙니다")
        if a.size == 0 or not np.isfinite(a[0]):
            raise _ProbeError(f"{p['var']} 에 값이 없습니다")
        d = int(p.get("digits", 0))
        if not 0 <= d <= 4:
            raise _ProbeError("digits 범위 오류")
        return int(round(float(a[0]))) if d == 0 else round(float(a[0]), d)
    if k == "threshold_yn":
        # (엔진 1.11.0) var 의 첫 값이 threshold 이상이면 'Y', 아니면 'N' (학생 예측값으로 독립 검산)
        import numpy as np
        th = p.get("threshold", 0.5)
        try:
            a = np.asarray(_var(p["var"]), dtype=float)
        except (TypeError, ValueError):
            raise _ProbeError(f"{p['var']} 가 숫자 배열이 아닙니다")
        if a.ndim == 2 and a.shape[1] == 2 and a.shape[0] >= 1:
            # 2열 softmax 출력 (to_categorical): 1번 클래스 확률이 더 크면 'Y'
            return "Y" if int(np.argmax(a[0])) == 1 else "N"
        a = a.reshape(-1)
        if a.size == 0 or not np.isfinite(a[0]):
            raise _ProbeError(f"{p['var']} 에 값이 없습니다")
        return "Y" if float(a[0]) >= float(th) else "N"
    if k == "frame_digest":
        # (엔진 1.11.0) DataFrame 의 인덱스, 컬럼 순서, dtype 종류, 값(실수는 9자리 반올림) 지문
        import hashlib
        df = _df(p["var"])
        h = hashlib.sha256()
        h.update(json.dumps([[str(i) for i in df.index], [str(c) for c in df.columns], [df[c].dtype.kind for c in df.columns]]).encode())
        for c in df.columns:
            vals = []
            for x in df[c].tolist():
                fx = _num(x)
                vals.append(None if (fx is None and (x is None or x != x)) else (round(fx, 9) if isinstance(x, float) else str(x)))
            h.update(json.dumps(vals).encode())
        return h.hexdigest()[:32]
    if k == "split_scaled_reproduced":
        # (엔진 1.11.0) 학생의 현재 frame 으로 분할을 다시 하고 StandardScaler 를 훈련 데이터에만 fit 해 변환한 값과 학생 변수를 비교
        import numpy as np
        from sklearn.model_selection import train_test_split
        from sklearn.preprocessing import StandardScaler
        df = _df(p["frame"])
        tgt = p.get("target")
        drop = list(p.get("drop") or [])
        if tgt not in drop or any(c not in df.columns for c in drop):
            raise _ProbeError("분할 기준 컬럼이 없습니다")
        ts, rs = p.get("test_size"), p.get("random_state")
        if not isinstance(ts, (int, float)) or isinstance(ts, bool) or not (0.0 < float(ts) < 1.0) or not isinstance(rs, int) or isinstance(rs, bool):
            raise _ProbeError("분할 설정 오류")
        X = df.drop(columns=drop); y = df[tgt]
        Xtr, Xte, ytr, yte = train_test_split(X, y, test_size=float(ts), random_state=rs, stratify=(y if p.get("stratify") is True else None))
        if p.get("scaler_kind", "standard") == "minmax":
            from sklearn.preprocessing import MinMaxScaler
            sc = MinMaxScaler().fit(Xtr)
        else:
            sc = StandardScaler().fit(Xtr)
        exp = {"X_train": sc.transform(Xtr), "X_test": sc.transform(Xte), "y_train": ytr.to_numpy(), "y_test": yte.to_numpy()}
        res = {}
        for key, vn in (p.get("outputs") or {}).items():
            got = _g_ns.get(vn) if isinstance(vn, str) and _NAME_RE.match(vn) else None
            try:
                g = np.asarray(got, dtype=float)
                res[key] = bool(g.shape == exp[key].shape and np.allclose(g, exp[key], rtol=1e-7, atol=1e-7))
            except Exception:
                res[key] = False
        return res
    if k == "path_exists":
        nm = p.get("path")
        if not isinstance(nm, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", nm):
            raise _ProbeError("경로 형식 오류")
        return os.path.isfile(nm)
    if k == "figure_count":
        return len(_g_last["figures"])
    if k == "bar_count":
        figs = _g_last["figures"]
        return figs[0]["bars"] if figs else 0
    raise _ProbeError(f"허용되지 않는 probe: {k}")

def _keras_obj(name):
    v = _var(name)
    if "_acf_keras" not in sys.modules:
        raise _ProbeError("tensorflow.keras 를 사용하지 않았습니다")
    return v, sys.modules["_acf_keras"]

def _keras_probe(k, p):
    # (엔진 1.11.0) 브라우저 Keras 호환 모듈의 학생 객체를 읽는다 (학습을 다시 하지 않음)
    if k == "keras_model" and p.get("path"):
        if "_acf_keras" not in sys.modules:
            raise _ProbeError("tensorflow.keras 를 사용하지 않았습니다")
        K = sys.modules["_acf_keras"]
        nm = p["path"]
        if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", nm) or not os.path.isfile(nm):
            raise _ProbeError(f"저장된 모델 파일 {nm} 이 없습니다")
        try:
            m = K.load_model(nm)
        except Exception:
            raise _ProbeError(f"{nm} 을 load_model 로 불러올 수 없습니다")
    elif k == "keras_model":
        m, K = _keras_obj(p["var"])
    if k == "keras_model":
        if not isinstance(m, K.Sequential):
            raise _ProbeError(f"{p['var']} 가 Sequential 모델이 아닙니다")
        f = p.get("field")
        if f == "layers":
            out = []
            for l in m.layers:
                t = type(l).__name__
                if t == "Dense":
                    out.append([t, l.units, l.activation])
                elif t == "Dropout":
                    out.append([t, round(l.rate, 6)])
                elif t == "Activation":
                    out.append([t, l.activation])
                else:
                    out.append([t])
            return out
        if f == "loss":
            return getattr(m, "loss", None)
        if f == "optimizer":
            o = getattr(m, "optimizer", None)
            return type(o).__name__.lower() if o is not None else None
        if f == "metrics":
            return list(getattr(m, "metrics_names", []))
        if f == "trained":
            return m.history is not None and len(m.history.epoch) > 0
        if f == "weights_fp":
            return K._weights_fp(m)
        if f == "model_fp":
            return K._model_fp(m)
        if f == "input_dim":
            shp = getattr(m, "_input", None)
            return int(shp[-1]) if shp else None
        raise _ProbeError("허용되지 않는 field")
    if k == "keras_history":
        h, K = _keras_obj(p["var"])
        if isinstance(h, K.Sequential):
            h = h.history
        if not isinstance(h, K.History):
            raise _ProbeError(f"{p['var']} 가 fit 이 돌려준 History 가 아닙니다")
        f = p.get("field")
        if f == "keys":
            return sorted(h.history)
        if f == "of_model":
            # model 의 마지막 fit 이 돌려준 History 이고 실제 에포크가 있으면 지표 이름, 아니면 None
            m2, _ = _keras_obj(p["model"])
            return sorted(h.history) if (m2.history is h and len(h.epoch) > 0) else None
        if f == "epochs":
            return len(h.epoch)
        if f == "values":
            key = p.get("key")
            if key not in h.history:
                raise _ProbeError(f"history 에 '{key}' 가 없습니다")
            return [float(v) for v in h.history[key]]
        if f == "params":
            return {kk: h.params.get(kk) for kk in ("epochs",)}
        raise _ProbeError("허용되지 않는 field")
    if k == "keras_callback":
        c, K = _keras_obj(p["var"])
        f = p.get("field")
        if f == "class":
            return type(c).__name__
        if not isinstance(c, K.Callback):
            raise _ProbeError(f"{p['var']} 가 콜백이 아닙니다")
        if f == "monitor_mode":
            # 감시 지표와 실제 개선 방향 (mode auto 는 지표 이름으로 결정)
            return [getattr(c, "monitor", None), K._mode(getattr(c, "monitor", ""), getattr(c, "mode", "auto"))]
        if f not in ("monitor", "patience", "restore_best_weights", "save_best_only", "filepath", "mode"):
            raise _ProbeError("허용되지 않는 field")
        return _norm(getattr(c, f, None))
    if k == "keras_checkpoint":
        # (엔진 1.11.0) ModelCheckpoint(var) 가 마지막으로 저장한 가중치가 지금 path 파일과 같은지, 저장 에포크가 감시 지표 최적 에포크인지
        import numpy as np
        c, K = _keras_obj(p["var"])
        if not isinstance(c, K.ModelCheckpoint):
            raise _ProbeError(f"{p['var']} 가 ModelCheckpoint 가 아닙니다")
        rec = getattr(c, "_acf_saved", None)
        nm = p.get("path")
        if not rec or not isinstance(nm, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", nm) or not os.path.isfile(nm):
            return {"file_is_saved": False, "best_epoch": False}
        try:
            fm = K.load_model(nm)
        except Exception:
            return {"file_is_saved": False, "best_epoch": False}
        same = rec["path"] == nm and K._model_fp(fm) == rec.get("model")
        h = getattr(getattr(c, "model", None), "history", None)
        vals = (h.history.get(c.monitor) if h is not None else None) or []
        best_ep = None
        if vals:
            arr = np.asarray(vals, dtype=float)
            best_ep = h.epoch[int(np.argmin(arr) if K._mode(c.monitor, c.mode) == "min" else np.argmax(arr))]
        return {"file_is_saved": bool(same), "best_epoch": bool(best_ep is not None and rec["epoch"] == best_ep and K._mode(c.monitor, c.mode) == "min")}
    if k == "keras_fit":
        # (엔진 1.11.0) 모델의 마지막 fit 호출 기록: params (epochs, batch_size), data (넘긴 훈련, 검증 데이터가 학생 변수와 같은지), callbacks (vars 가 모두 전달됐는지)
        m, K = _keras_obj(p["var"])
        rec = getattr(m, "_acf_fit", None)
        if not rec:
            raise _ProbeError(f"{p['var']} 로 fit 을 실행하지 않았습니다")
        f = p.get("field")
        if f == "params":
            return {"epochs": rec["epochs"], "batch_size": rec["batch_size"]}
        if f == "data":
            def same(fp, vn):
                if fp is None or not isinstance(vn, str) or not _NAME_RE.match(vn) or vn not in _g_ns:
                    return False
                return K._fingerprint(_g_ns[vn]) == fp
            out = {"train": same(rec["train"][0], p.get("X")) and same(rec["train"][1], p.get("y"))}
            if p.get("X_eval"):
                out["valid"] = bool(rec["valid"]) and same(rec["valid"][0], p.get("X_eval")) and same(rec["valid"][1], p.get("y_eval"))
            return out
        if f == "callbacks":
            names = list(p.get("vars") or [])
            if not names or any(not _NAME_RE.match(str(n)) for n in names):
                raise _ProbeError("콜백 변수 이름 오류")
            return all(n in _g_ns and id(_g_ns[n]) in rec["callbacks"] for n in names)
        raise _ProbeError("허용되지 않는 field")
    if k == "keras_predict":
        import numpy as np
        if "_acf_keras" not in sys.modules:
            raise _ProbeError("tensorflow.keras 를 사용하지 않았습니다")
        K = sys.modules["_acf_keras"]
        if p.get("path"):
            nm = p["path"]
            if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", nm) or not os.path.isfile(nm):
                raise _ProbeError(f"저장된 모델 파일 {nm} 이 없습니다")
            m = K.load_model(nm)
        else:
            m = _var(p["model"])
        X = np.asarray(_var(p["X"]), dtype=float)
        if X.ndim == 1:
            X = X.reshape(1, -1)
        pr = m.predict(X, verbose=0)
        out = p.get("output", "proba")
        if out == "proba":
            return [[float(v) for v in r] for r in pr]
        if out == "proba01":
            # 분류 확률: 모두 유한하고 0~1 이어야 함 (회귀형에는 쓰지 않음)
            if not np.all(np.isfinite(pr)) or np.any(pr < 0) or np.any(pr > 1):
                raise _ProbeError("저장 모델의 예측이 0~1 확률 범위를 벗어납니다. 출력층 활성화 함수를 확인하세요")
            return [[float(v) for v in r] for r in pr]
        if out == "label":
            if pr.shape[1] == 1:
                return [int(v >= float(p.get("threshold", 0.5))) for v in pr[:, 0]]
            return [int(v) for v in pr.argmax(1)]
        if out == "round":
            return [int(round(float(v))) for v in pr[:, 0]]
        raise _ProbeError("허용되지 않는 output")

def _close(a, b, abs_tol, rel_tol):
    if isinstance(a, bool) or isinstance(b, bool):
        return a == b
    fa, fb = _num(a), _num(b)
    if fa is None or fb is None:
        return False
    return abs(fa - fb) <= max(abs_tol, rel_tol * abs(fb))

def _approx(a, b, abs_tol, rel_tol):
    if isinstance(b, dict) and "__series__" in b:
        if not (isinstance(a, dict) and "__series__" in a):
            return False
        sa, sb = a["__series__"], b["__series__"]
        da = dict(zip(sa["index"], sa["values"]))
        db = dict(zip(sb["index"], sb["values"]))
        # (엔진 1.10.1) 이름 집합만이 아니라 개수까지 같아야 함: 중복 행(같은 이름 두 번)이 dict 로 합쳐져 통과하는 것을 막음
        if sorted(map(str, sa["index"])) != sorted(map(str, sb["index"])):
            return False
        return set(da) == set(db) and all(_close(da[k], db[k], abs_tol, rel_tol) for k in db)
    if isinstance(b, list):
        return isinstance(a, list) and len(a) == len(b) and all(_approx(x, y, abs_tol, rel_tol) for x, y in zip(a, b))
    if isinstance(b, dict):
        return isinstance(a, dict) and set(a) == set(b) and all(_approx(a[k], b[k], abs_tol, rel_tol) for k in b)
    if isinstance(b, str) or b is None:
        return a == b
    return _close(a, b, abs_tol, rel_tol)

def _flat_numbers(x):
    if isinstance(x, dict) and "__series__" in x:
        return [v for v in x["__series__"]["values"] if _num(v) is not None]
    if isinstance(x, list):
        return [v for v in x if _num(v) is not None]
    return [x]

def _expect(actual, e, expected):
    op = e.get("op")
    at, rt = float(e.get("abs_tol", 1e-9)), float(e.get("rel_tol", 1e-9))
    if op == "eq":
        return actual == expected
    if op == "approx":
        return _approx(actual, expected, at, rt)
    if op == "in_range":
        a = _num(actual)
        return a is not None and (e.get("min") is None or a >= e["min"]) and (e.get("max") is None or a <= e["max"])
    if op == "contains_all":
        return isinstance(actual, list) and all(x in actual for x in expected)
    if op == "excludes_all":
        return isinstance(actual, list) and not any(x in actual for x in expected)
    if op == "set_eq":
        # (엔진 1.10.1) 순서는 무시하되 중복은 구별 (같은 이름이 두 번이면 다름)
        return isinstance(actual, list) and sorted(map(str, actual)) == sorted(map(str, expected))
    if op == "approx_contains":
        exp = _flat_numbers(expected)
        return isinstance(actual, list) and len(exp) > 0 and all(any(_close(a, x, at, rt) for a in actual) for x in exp)
    if op == "any_approx":
        return isinstance(actual, list) and any(_approx(a, expected, at, rt) for a in actual)
    if op == "text_contains_all":
        return isinstance(actual, str) and all(str(x) in actual for x in (expected or []))
    if op == "truthy":
        return bool(actual) is True
    raise _ProbeError(f"허용되지 않는 비교: {op}")

def _safe(v):
    """JSON 표준 밖의 값(inf, nan) 제거 — JS JSON.parse 가 실패하지 않도록"""
    if isinstance(v, float) and not math.isfinite(v):
        return "nan" if math.isnan(v) else ("inf" if v > 0 else "-inf")
    if isinstance(v, list):
        return [_safe(x) for x in v]
    if isinstance(v, dict):
        return {k: _safe(x) for k, x in v.items()}
    return v

def _g_check(profile_json):
    prof = json.loads(profile_json)
    out = []
    for c in prof["checks"]:
        r = {"id": c["id"], "passed": False}
        try:
            actual = _probe(c["probe"])
            e = c["expect"]
            if "ref_probe" in e:
                expected = _probe(e["ref_probe"])
            else:
                expected = e.get("value")
            r["passed"] = bool(_expect(actual, e, expected))
            a = _safe(actual)
            r["actual"] = a if len(json.dumps(a, default=str)) < 2000 else "(값이 너무 큼)"
        except _ProbeError as ex:
            r["detail"] = str(ex)[:300]
        except Exception as ex:
            r["detail"] = f"검사 중 오류: {type(ex).__name__}: {str(ex)[:200]}"
        out.append(r)
    return json.dumps(_safe(out), default=str, allow_nan=False)

def _g_probe_value(probe_json):
    """기대값 계산 도구 전용: probe 값(정규화)을 JSON 으로"""
    try:
        return json.dumps({"ok": True, "value": _safe(_probe(json.loads(probe_json)))}, default=str, allow_nan=False)
    except Exception as ex:
        return json.dumps({"ok": False, "error": f"{type(ex).__name__}: {ex}"})

def _g_pre_capture(profile_json):
    prof = json.loads(profile_json)
    _g_pre.clear()
    for c in prof["checks"]:
        p = c["probe"]
        if p.get("kind") == "imputation_from_source":
            try:
                src = _col(p["source"], p["column"])
                stat = p.get("stat")
                if stat not in ("mean", "median"):
                    continue
                vals = [_num(x) for x in src.tolist()]
                miss = [i for i, x in enumerate(vals) if x is None]
                _g_pre[("src", p["source"], p["column"])] = {"index": list(map(str, src.index)), "values": vals, "missing_pos": miss,
                                                            "missing_set": set(miss), "stat": float(getattr(src, stat)())}
            except Exception:
                pass
        if p.get("kind") == "frame_unchanged":
            try:
                src = _df(p["source"])
                _g_pre[("frame", p["source"])] = {"index": [str(i) for i in src.index], "columns": [str(c) for c in src.columns],
                    "kinds": {str(c): src[c].dtype.kind for c in src.columns}, "values": {str(c): src[c].tolist() for c in src.columns}}
            except Exception:
                pass
        if p.get("kind") == "imputed_values":
            try:
                s = _col(p["var"], p["column"])
                _g_pre[(p["var"], p["column"])] = {"mask": list(s[s.isna()].index), "mean": float(s.mean()), "median": float(s.median())}
            except Exception:
                pass
    return "ok"

def _g_tick_label(ax, x):
    # x 위치에서 가장 가까운 x 눈금 글자
    ticks = list(ax.get_xticks()); labs = [t.get_text() for t in ax.get_xticklabels()]
    if not ticks or len(ticks) != len(labs):
        return None
    i = min(range(len(ticks)), key=lambda j: abs(ticks[j] - x))
    return labs[i] if abs(ticks[i] - x) <= 0.5 else None

def _g_fig_tables(ax):
    # (엔진 1.11.0) 그래프 데이터 검증용: 막대 표 {x 눈금: 높이들(정렬)}, 상자 표 {x 눈금: [Q1, 중앙값, Q3]}, 히트맵 값과 눈금, 범례 글자별 선 y 값
    import numpy as np
    out = {"bar_table": {}, "box_table": {}, "heatmap": None, "legend_lines": {}, "rects": [], "scatter": None}
    rs = [q for q in ax.patches if type(q).__name__ == "Rectangle"]
    if len(rs) <= 400:
        out["rects"] = sorted([[float(q.get_x()), float(q.get_width()), float(q.get_height())] for q in rs])
    pts = [np.asarray(c.get_offsets(), dtype=float) for c in ax.collections if type(c).__name__ == "PathCollection" and len(c.get_offsets())]
    if pts:
        allp = np.concatenate(pts)
        if allp.ndim == 2 and allp.shape[1] == 2 and len(allp) <= 20000:
            out["scatter"] = allp.tolist()
    # 막대 색 -> 범례 글자 (hue). 범례가 없으면 ""
    colmap = {}
    lg = ax.get_legend()
    if lg is not None:
        hs = getattr(lg, "legend_handles", None) or getattr(lg, "legendHandles", [])
        for h, t in zip(hs, lg.get_texts()):
            try:
                colmap[tuple(round(float(x), 4) for x in h.get_facecolor())] = t.get_text()
            except Exception:
                pass
    for r in ax.patches:
        if type(r).__name__ == "Rectangle" and r.get_height() != 0 and np.isfinite(r.get_height()):
            lab = _g_tick_label(ax, r.get_x() + r.get_width() / 2)
            if lab is None:
                continue
            hue = colmap.get(tuple(round(float(x), 4) for x in r.get_facecolor()), "?") if colmap else ""
            cell = out["bar_table"].setdefault(lab, {})
            cell[hue] = round(cell.get(hue, 0.0) + float(r.get_height()), 9)
    boxes = []
    for pp in ax.patches:
        if type(pp).__name__ == "PathPatch":
            vs = np.asarray(pp.get_path().vertices, dtype=float)
            if len(vs):
                vs = pp.get_patch_transform().transform(vs) if hasattr(pp, "get_patch_transform") else vs
                boxes.append((float(vs[:, 0].min()), float(vs[:, 0].max()), float(vs[:, 1].min()), float(vs[:, 1].max())))
    if not boxes:
        for l in ax.get_lines():
            xd, yd = np.asarray(l.get_xdata(), dtype=float), np.asarray(l.get_ydata(), dtype=float)
            if len(xd) == 5 and xd[0] == xd[-1] and yd[0] == yd[-1] and len(set(np.round(xd, 9))) == 2 and len(set(np.round(yd, 9))) == 2:
                boxes.append((float(xd.min()), float(xd.max()), float(yd.min()), float(yd.max())))
    for x0, x1, q1, q3 in boxes:
        med = None
        for l in ax.get_lines():
            xd, yd = np.asarray(l.get_xdata(), dtype=float), np.asarray(l.get_ydata(), dtype=float)
            if len(xd) == 2 and yd[0] == yd[1] and q1 - 1e-9 <= yd[0] <= q3 + 1e-9 and abs((xd.max() - xd.min()) - (x1 - x0)) <= 1e-6 * max(1.0, x1 - x0) and abs(xd.min() - x0) <= 1e-6 * max(1.0, x1 - x0):
                med = float(yd[0]); break
        lab = _g_tick_label(ax, (x0 + x1) / 2)
        if lab is not None:
            out["box_table"][lab] = [round(q1, 9), (round(med, 9) if med is not None else None), round(q3, 9)]
    for c in ax.collections:
        if type(c).__name__ == "QuadMesh":
            a = np.asarray(c.get_array(), dtype=float)
            if a.size <= 900:
                out["heatmap"] = {"x": [t.get_text() for t in ax.get_xticklabels()], "y": [t.get_text() for t in ax.get_yticklabels()],
                                  "xt": [float(v) for v in ax.get_xticks()], "yt": [float(v) for v in ax.get_yticks()],
                                  "values": [None if not np.isfinite(v) else round(float(v), 9) for v in a.reshape(-1)],
                                  "annots": [[float(t.get_position()[0]), float(t.get_position()[1]), t.get_text()] for t in ax.texts[:900]]}
            break
    hs, ls = ax.get_legend_handles_labels()
    for h, lab in zip(hs, ls):
        if hasattr(h, "get_ydata") and lab not in out["legend_lines"]:
            try:
                out["legend_lines"][str(lab)] = [float(v) for v in list(h.get_ydata())[:500]]
            except Exception:
                pass
    return out

def _g_figs():
    # (엔진 1.11.0) 셀이 만든 그림마다 막대, 선, 제목, 축 이름, 범례, 주석 글자, 산점도 점, 선 y값까지 기록 (seaborn 포함)
    if "matplotlib.pyplot" not in sys.modules:
        return []
    import matplotlib.pyplot as plt
    out = []
    for num in plt.get_fignums()[:5]:
        fig = plt.figure(num)
        info = {"bars": 0, "axes": len(fig.axes), "lines": 0, "line_ydata": [], "title": "", "xlabel": "", "ylabel": "",
                "legend": [], "texts": 0, "points": 0, "suptitle": (fig._suptitle.get_text() if getattr(fig, "_suptitle", None) else "")}
        for i, ax in enumerate(fig.axes):
            info["bars"] += sum(1 for p in ax.patches if type(p).__name__ == "Rectangle" and p.get_height() != 0)
            ls = [l for l in ax.get_lines() if len(l.get_ydata()) > 1 or i == 0]
            info["lines"] += len(ls)
            for l in ls[:6]:
                try:
                    info["line_ydata"].append([float(v) for v in list(l.get_ydata())[:500]])
                except Exception:
                    pass
            info["texts"] += len(ax.texts)
            info["points"] += int(sum(len(c.get_offsets()) for c in ax.collections if hasattr(c, "get_offsets")))
            if i == 0 or not info["title"]:
                info["title"] = info["title"] or str(ax.get_title())
            if i == 0:
                info["xlabel"], info["ylabel"] = str(ax.get_xlabel()), str(ax.get_ylabel())
            lg = ax.get_legend()
            if lg is not None:
                info["legend"] += [t.get_text() for t in lg.get_texts()]
        for lg in getattr(fig, "legends", []):
            info["legend"] += [t.get_text() for t in lg.get_texts()]
        if fig.axes:
            try:
                info.update(_g_fig_tables(fig.axes[0]))
            except Exception:
                pass
        out.append(info)
    plt.close("all")
    return out

async def _g_run(code):
    buf = io.StringIO()
    ok, err = True, None
    _g_last["result"] = None
    before = {k: id(v) for k, v in _g_ns.items()}
    with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(io.StringIO()):
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                _g_last["result"] = await eval_code_async(code, globals=_g_ns)
        except BaseException as e:
            ok = False
            err = {"ename": type(e).__name__, "evalue": str(e)[:500]}
    _g_last["stdout"] = buf.getvalue()[:MAX_STDOUT]
    _g_last["changed"] = [k for k, v in _g_ns.items() if not k.startswith("_") and before.get(k) != id(v)]
    try:
        _g_last["figures"] = _g_figs()
    except Exception:
        _g_last["figures"] = []
    return json.dumps({"ok": ok, "error": err, "stdout_chars": len(_g_last["stdout"])}, allow_nan=False)
`;
